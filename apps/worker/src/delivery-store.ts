import {
  decryptSecret,
  endpointSecretContext,
  enqueueDeadLetter,
  parseRetryAfter,
  query,
  retryDelayMs,
  withTransaction,
  type deliveryStatusSchema,
  type Pool,
  type Random,
  type RetryPolicy,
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
  nextAttemptAt: Date | null;
  endpointUrl: string;
  endpointStatus: 'active' | 'paused';
  timeoutMs: number;
  ratePerSec: number;
  burst: number;
}

export async function loadDeliveryContext(
  pool: Pool,
  deliveryId: string,
  tenantId: string,
): Promise<DeliveryContext | null> {
  const [row] = await query<DeliveryContext>(
    pool,
    `SELECT d.id AS "deliveryId", d.tenant_id AS "tenantId", d.event_id AS "eventId",
            d.endpoint_id AS "endpointId", d.status, d.round, d.next_attempt_at AS "nextAttemptAt",
            e.url AS "endpointUrl", e.status AS "endpointStatus", e.timeout_ms AS "timeoutMs",
            e.rate_limit_per_sec AS "ratePerSec", e.rate_limit_burst AS "burst"
       FROM deliveries d
       JOIN endpoints e ON e.id = d.endpoint_id AND e.tenant_id = d.tenant_id
      WHERE d.id = $1 AND d.tenant_id = $2`,
    [deliveryId, tenantId],
  );
  return row ?? null;
}

/** Step 3: the endpoint is paused, so the delivery waits as `parked` until it is resumed. */
export async function parkDelivery(
  pool: Pool,
  deliveryId: string,
  tenantId: string,
): Promise<void> {
  await query(
    pool,
    `UPDATE deliveries SET status = 'parked', requeue_count = 0, updated_at = now()
      WHERE id = $1 AND tenant_id = $2 AND status IN ('pending', 'retrying')`,
    [deliveryId, tenantId],
  );
}

/** Why a delivery waits without using an attempt (`deliveries.defer_reason`). */
export type DeferReason = 'breaker_open' | 'rate_limited' | 'secret_unavailable';

/**
 * Deferral (BUILD_SPEC 5.4): breaker open, no rate-limit token, or no usable signing secret. The
 * delivery waits as `retrying` until `dueAtMs`, and NO attempt is used: attempt_count and
 * round_attempts do not change. `defer_reason` records why, for the dashboard's "why delayed?" chip;
 * the next claim clears it. Returns false if the delivery was no longer pending/retrying.
 */
export async function deferDelivery(
  pool: Pool,
  deliveryId: string,
  tenantId: string,
  dueAtMs: number,
  reason: DeferReason,
): Promise<boolean> {
  const rows = await query(
    pool,
    `UPDATE deliveries
        SET status = 'retrying', next_attempt_at = to_timestamp($3::double precision / 1000),
            defer_reason = $4, requeue_count = 0, updated_at = now()
      WHERE id = $1 AND tenant_id = $2 AND status IN ('pending', 'retrying')
      RETURNING id`,
    [deliveryId, tenantId, dueAtMs, reason],
  );
  return rows.length === 1;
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
 * expiry in the future (the old secret during a rotation's overlap window).
 * null when the endpoint has no usable secret: none active, or one that does not decrypt (another
 * SECRET_ENC_KEY, or tampered bytes). Database errors still throw (they are transient).
 */
export async function loadSigningSecrets(
  pool: Pool,
  endpointId: string,
  tenantId: string,
  secretKey: Buffer,
): Promise<string[] | null> {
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
  if (rows.length === 0) return null;
  try {
    return rows.map((row) =>
      decryptSecret(row.secret_enc, secretKey, endpointSecretContext(endpointId)),
    );
  } catch {
    // AES-GCM refused: encrypted with another SECRET_ENC_KEY, or the bytes were changed. This will
    // not fix itself on a retry in a second, so it is NOT an "unexpected" error (see process-message).
    return null;
  }
}

export interface RecordedAttempt {
  /** The delivery's new status; null when our lease had been lost (nothing changed). */
  status: DeliveryStatus | null;
  leaseLost: boolean;
  /** When `retrying`: the due time to put in the retry schedule (epoch ms). */
  nextAttemptAtMs: number | null;
  /**
   * When `delivered`: seconds from the event's creation to delivery, both on the PostgreSQL clock
   * (`delivered_at - events.created_at`, the same formula PERF.md uses). Otherwise null.
   */
  e2eSeconds: number | null;
}

/**
 * Decides what happens after an attempt (BUILD_SPEC 5.4, 5.11):
 *   success                          -> delivered
 *   failure, attempts left in round  -> retrying, due after backoff (or Retry-After on 429/503)
 *   failure, round's attempts used   -> dead
 */
export function nextStateAfter(
  result: HttpAttemptResult,
  claim: ClaimedAttempt,
  options: { policy: RetryPolicy; nowMs: number; random?: Random },
): { status: 'delivered' | 'retrying' | 'dead'; nextAttemptAtMs: number | null } {
  if (result.outcome === 'success') return { status: 'delivered', nextAttemptAtMs: null };
  if (claim.roundAttempts >= options.policy.maxAttempts)
    return { status: 'dead', nextAttemptAtMs: null };
  const honourRetryAfter = result.statusCode === 429 || result.statusCode === 503;
  const delay = retryDelayMs(claim.roundAttempts, options.policy, {
    random: options.random,
    retryAfterMs: honourRetryAfter ? parseRetryAfter(result.retryAfter, options.nowMs) : null,
  });
  return { status: 'retrying', nextAttemptAtMs: options.nowMs + delay };
}

/**
 * Step 8, in ONE transaction: finish the attempt row, move the delivery on, and, if it is now dead,
 * write the dead-letter outbox row in the same transaction (so "dead" and "on the DLQ topic" cannot
 * disagree). The retry schedule (Redis) is updated by the caller AFTER the commit.
 *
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
    policy: RetryPolicy;
    nowMs: number;
    random?: Random;
  },
): Promise<RecordedAttempt> {
  const { claim, result } = input;
  const next = nextStateAfter(result, claim, input);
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

    const updated = await query<{ status: DeliveryStatus; e2eSeconds: number | null }>(
      client,
      `UPDATE deliveries
          SET status = $3,
              last_status_code = $4,
              last_error = $5,
              delivered_at = CASE WHEN $3 = 'delivered' THEN now() ELSE delivered_at END,
              dead_at = CASE WHEN $3 = 'dead' THEN now() ELSE dead_at END,
              next_attempt_at = CASE WHEN $7::double precision IS NULL THEN NULL
                                     ELSE to_timestamp($7::double precision / 1000) END,
              lease_owner = NULL,
              lease_expires_at = NULL,
              updated_at = now()
        WHERE id = $1 AND tenant_id = $2 AND status = 'in_flight' AND lease_owner = $6
        RETURNING status,
                  CASE WHEN status = 'delivered' THEN
                    EXTRACT(EPOCH FROM delivered_at - (SELECT e.created_at FROM events e
                                                        WHERE e.id = deliveries.event_id))::float8
                  END AS "e2eSeconds"`,
      [
        input.deliveryId,
        claim.tenantId,
        next.status,
        result.statusCode,
        lastError,
        input.workerId,
        next.nextAttemptAtMs,
      ],
    );
    const row = updated[0];
    if (!row) return { status: null, leaseLost: true, nextAttemptAtMs: null, e2eSeconds: null };
    if (row.status === 'dead') await enqueueDeadLetter(client, input.deliveryId);
    return {
      status: row.status,
      leaseLost: false,
      nextAttemptAtMs: next.nextAttemptAtMs,
      e2eSeconds: row.e2eSeconds,
    };
  });
}

/** Short, metadata-only reason stored in `deliveries.last_error` (never a response body). */
function describeFailure(result: HttpAttemptResult): string {
  if (result.statusCode !== null) return `http_${result.statusCode}`;
  return `${result.outcome}: ${result.errorClass ?? 'unknown'}`;
}
