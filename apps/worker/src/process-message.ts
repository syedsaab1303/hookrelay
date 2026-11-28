import {
  buildWebhookHeaders,
  serializeWebhookBody,
  type DeliveryMessage,
  type Pool,
} from '@hookrelay/core';
import type { Dispatcher } from 'undici';
import {
  loadDeliveryContext,
  loadEvent,
  loadSigningSecrets,
  parkDelivery,
  recordAttemptResult,
  type DeliveryStatus,
} from './delivery-store';
import { sendWebhook, type HttpOutcome } from './http-client';
import { claimDelivery } from './lease';

/**
 * The worker algorithm for one Kafka message (BUILD_SPEC 5.2). Step 1 (parse, DLQ) lives in the
 * consumer; step 9 (commit the offset) too, after this function returned. Here:
 *   2. load the delivery; skip it if it is gone, finished, or the message is from an older round
 *   3. endpoint paused -> park
 *   4-5. circuit breaker and rate limit: M4
 *   6. claim the lease; somebody else has it -> skip
 *   7. sign and POST
 *   8. record the attempt and the new status in one transaction
 *
 * The skips in steps 2 and 6 are what make the consumer IDEMPOTENT: a duplicate message for a delivery
 * that is already delivered, or being delivered by another worker, does nothing.
 */

export interface ProcessDeps {
  pool: Pool;
  agent: Dispatcher;
  workerId: string;
  leaseMs: number;
  secretKey: Buffer;
  maxResponseBytes: number;
  /** Clock in milliseconds, injectable for tests. */
  now?: () => number;
}

export type SkipReason =
  | 'not_found' // no such delivery in this tenant (or a stale message for a deleted row)
  | 'already_delivered'
  | 'dead'
  | 'stale_round' // the delivery was replayed since this message was written
  | 'not_claimable'; // another worker holds the lease, or the status changed under us

export type ProcessResult =
  | { kind: 'skipped'; reason: SkipReason; status?: DeliveryStatus }
  | { kind: 'parked' }
  | {
      kind: 'attempted';
      eventId: string;
      attemptNo: number;
      outcome: HttpOutcome;
      statusCode: number | null;
      latencyMs: number;
      /** The delivery's status after this attempt; null when the lease was lost. */
      status: DeliveryStatus | null;
      leaseLost: boolean;
    };

/** Every HTTP call ends at least this long before the lease does. */
const LEASE_SAFETY_MARGIN_MS = 1_000;
const MIN_HTTP_TIMEOUT_MS = 1_000;

export async function processDeliveryMessage(
  deps: ProcessDeps,
  message: DeliveryMessage,
): Promise<ProcessResult> {
  const now = deps.now ?? Date.now;

  // 2. Postgres is the source of truth; the message is only a pointer.
  const ctx = await loadDeliveryContext(deps.pool, message.delivery_id, message.tenant_id);
  if (!ctx) return { kind: 'skipped', reason: 'not_found' };
  if (ctx.status === 'delivered') return { kind: 'skipped', reason: 'already_delivered' };
  if (ctx.status === 'dead') return { kind: 'skipped', reason: 'dead' };
  if (message.round < ctx.round) return { kind: 'skipped', reason: 'stale_round' };

  // 3.
  if (ctx.endpointStatus === 'paused') {
    await parkDelivery(deps.pool, ctx.deliveryId, ctx.tenantId);
    return { kind: 'parked' };
  }

  // 4-5. Breaker and token bucket (M4) go here. A deferral will not consume an attempt.

  // Prepare before claiming, so a configuration problem (no secret, wrong SECRET_ENC_KEY) fails the
  // message without burning one of the customer's attempts.
  const secrets = await loadSigningSecrets(deps.pool, ctx.endpointId, ctx.tenantId, deps.secretKey);
  if (secrets.length === 0)
    throw new Error(`endpoint ${ctx.endpointId} has no active signing secret`);
  const event = await loadEvent(deps.pool, ctx.eventId, ctx.tenantId);
  if (!event) throw new Error(`event ${ctx.eventId} of delivery ${ctx.deliveryId} not found`);
  const body = serializeWebhookBody(event); // serialised ONCE: these bytes are signed and sent

  // 6.
  const claim = await claimDelivery(deps.pool, {
    deliveryId: ctx.deliveryId,
    workerId: deps.workerId,
    leaseMs: deps.leaseMs,
  });
  if (!claim) return { kind: 'skipped', reason: 'not_claimable', status: ctx.status };

  // 7. The HTTP call always ends before our lease does, so a healthy worker never loses its lease.
  const headers = buildWebhookHeaders({
    eventId: ctx.eventId,
    deliveryId: ctx.deliveryId,
    attemptNo: claim.attemptNo,
    body,
    secrets,
    nowSeconds: Math.floor(now() / 1000),
  });
  const timeoutMs = Math.max(
    MIN_HTTP_TIMEOUT_MS,
    Math.min(ctx.timeoutMs, deps.leaseMs - LEASE_SAFETY_MARGIN_MS),
  );
  const result = await sendWebhook(deps.agent, {
    url: ctx.endpointUrl,
    headers,
    body,
    timeoutMs,
    maxResponseBytes: deps.maxResponseBytes,
  });

  // 8.
  const recorded = await recordAttemptResult(deps.pool, {
    deliveryId: ctx.deliveryId,
    workerId: deps.workerId,
    claim,
    result,
  });

  return {
    kind: 'attempted',
    eventId: ctx.eventId,
    attemptNo: claim.attemptNo,
    outcome: result.outcome,
    statusCode: result.statusCode,
    latencyMs: result.latencyMs,
    status: recorded.status,
    leaseLost: recorded.leaseLost,
  };
}
