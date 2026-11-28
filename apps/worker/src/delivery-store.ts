import {
  decryptSecret,
  endpointSecretContext,
  query,
  withTransaction,
  type deliveryStatusSchema,
  type Pool,
} from '@hookrelay/core';
import type { z } from 'zod';
import type { HttpAttemptResult } from './http-client';
import type { ClaimedAttempt } from './lease';

/**
 * The worker's SQL. The worker is not an API request, so it has no TenantScope; instead every query
 * filters on BOTH the row id and the tenant id from the Kafka message. A message whose tenant does not
 * own the delivery simply finds nothing.
 */

export type DeliveryStatus = z.infer<typeof deliveryStatusSchema>;

/** What the worker needs to decide what to do with a message (BUILD_SPEC 5.2 step 2). */
export interface DeliveryContext {
  deliveryId: string;
  tenantId: string;
  eventId: string;
  endpointId: string;
  status: DeliveryStatus;
  round: number;
  endpointUrl: string;
  endpointStatus: 'active' | 'paused';
  timeoutMs: number;
}

export async function loadDeliveryContext(
  pool: Pool,
  deliveryId: string,
  tenantId: string,
): Promise<DeliveryContext | null> {
  const [row] = await query<DeliveryContext>(
    pool,
    `SELECT d.id AS "deliveryId", d.tenant_id AS "tenantId", d.event_id AS "eventId",
            d.endpoint_id AS "endpointId", d.status, d.round,
            e.url AS "endpointUrl", e.status AS "endpointStatus", e.timeout_ms AS "timeoutMs"
       FROM deliveries d
       JOIN endpoints e ON e.id = d.endpoint_id AND e.tenant_id = d.tenant_id
      WHERE d.id = $1 AND d.tenant_id = $2`,
    [deliveryId, tenantId],
  );
  return row ?? null;
}

/** Step 3: the endpoint is paused, so the delivery waits as `parked` until it is resumed (M3). */
export async function parkDelivery(
  pool: Pool,
  deliveryId: string,
  tenantId: string,
): Promise<void> {
  await query(
    pool,
    `UPDATE deliveries SET status = 'parked', updated_at = now()
      WHERE id = $1 AND tenant_id = $2 AND status IN ('pending', 'retrying')`,
    [deliveryId, tenantId],
  );
}

export interface EventForDelivery {
  type: string;
  payload: unknown;
  createdAt: Date;
}

export async function loadEvent(
  pool: Pool,
  eventId: string,
  tenantId: string,
): Promise<EventForDelivery | null> {
  const [row] = await query<EventForDelivery>(
    pool,
    `SELECT type, payload, created_at AS "createdAt"
       FROM events WHERE id = $1 AND tenant_id = $2`,
    [eventId, tenantId],
  );
  return row ?? null;
}

/**
 * The endpoint's active signing secrets, newest first, decrypted. "Active" = no expiry yet, or an
 * expiry in the future (the old secret during a rotation's overlap window, M4).
 * Throws if a secret does not decrypt (wrong SECRET_ENC_KEY): that is a worker misconfiguration.
 */
export async function loadSigningSecrets(
  pool: Pool,
  endpointId: string,
  tenantId: string,
  secretKey: Buffer,
): Promise<string[]> {
  const rows = await query<{ secret_enc: Buffer }>(
    pool,
    `SELECT s.secret_enc
       FROM endpoint_secrets s
       JOIN endpoints e ON e.id = s.endpoint_id
      WHERE s.endpoint_id = $1 AND e.tenant_id = $2
        AND (s.expires_at IS NULL OR s.expires_at > now())
      ORDER BY s.created_at DESC, s.id`,
    [endpointId, tenantId],
  );
  return rows.map((row) =>
    decryptSecret(row.secret_enc, secretKey, endpointSecretContext(endpointId)),
  );
}

/**
 * Step 8, in ONE transaction: finish the attempt row and move the delivery on.
 *   success -> `delivered`
 *   failure -> `retrying` (M2 has no retry schedule yet: M3 adds backoff + the Redis ZSET, and `dead`
 *              when the attempts run out)
 * The delivery is only updated while this worker still holds the lease. If the lease expired during
 * the HTTP call and another worker claimed the delivery, our late result must not overwrite theirs:
 * we still record OUR attempt, and report `leaseLost`.
 */
export async function recordAttemptResult(
  pool: Pool,
  input: {
    deliveryId: string;
    workerId: string;
    claim: ClaimedAttempt;
    result: HttpAttemptResult;
  },
): Promise<{ status: DeliveryStatus | null; leaseLost: boolean }> {
  const { claim, result } = input;
  const nextStatus: DeliveryStatus = result.outcome === 'success' ? 'delivered' : 'retrying';
  const lastError = result.outcome === 'success' ? null : describeFailure(result);

  return withTransaction(pool, async (client) => {
    await query(
      client,
      `UPDATE delivery_attempts
          SET outcome = $2, status_code = $3, latency_ms = $4, error_class = $5,
              response_snippet = $6, finished_at = now()
        WHERE id = $1 AND outcome = 'in_flight'`,
      [
        claim.attemptId,
        result.outcome,
        result.statusCode,
        result.latencyMs,
        result.errorClass,
        result.responseSnippet,
      ],
    );

    const updated = await query<{ status: DeliveryStatus }>(
      client,
      `UPDATE deliveries
          SET status = $3,
              last_status_code = $4,
              last_error = $5,
              delivered_at = CASE WHEN $3 = 'delivered' THEN now() ELSE delivered_at END,
              next_attempt_at = NULL,
              lease_owner = NULL,
              lease_expires_at = NULL,
              updated_at = now()
        WHERE id = $1 AND tenant_id = $2 AND status = 'in_flight' AND lease_owner = $6
        RETURNING status`,
      [input.deliveryId, claim.tenantId, nextStatus, result.statusCode, lastError, input.workerId],
    );
    const row = updated[0];
    return { status: row?.status ?? null, leaseLost: row === undefined };
  });
}

/** Short, metadata-only reason stored in `deliveries.last_error` (never a response body). */
function describeFailure(result: HttpAttemptResult): string {
  if (result.statusCode !== null) return `http_${result.statusCode}`;
  return `${result.outcome}: ${result.errorClass ?? 'unknown'}`;
}
