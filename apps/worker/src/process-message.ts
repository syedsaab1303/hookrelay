import {
  breakerAllow,
  breakerRecord,
  buildWebhookHeaders,
  checkEndpointTarget,
  scheduleRetry,
  serializeWebhookBody,
  takeToken,
  type BreakerConfig,
  type DeliveryMessage,
  type Logger,
  type Pool,
  type Random,
  type Redis,
  type RetryPolicy,
  type SsrfOptions,
} from '@hookrelay/core';
import type { Dispatcher } from 'undici';
import {
  deferDelivery,
  loadDeliveryContext,
  loadEvent,
  loadSigningSecrets,
  parkDelivery,
  recordAttemptResult,
  type DeferReason,
  type DeliveryStatus,
} from './delivery-store';
import { sendWebhook, type HttpAttemptResult, type HttpOutcome } from './http-client';
import { claimDelivery } from './lease';

/**
 * The worker algorithm for one Kafka message (BUILD_SPEC 5.2). Step 1 (parse, DLQ) and step 9 (commit
 * the offset) live in the consumer. Here:
 *   2. load the delivery; skip it if gone, finished, from an older round, or not due yet
 *   3. endpoint paused -> park
 *   4. circuit breaker open -> defer (no attempt used)
 *   5. no rate-limit token -> defer (no attempt used)
 *   6. claim the lease; somebody else has it -> skip
 *   7. SSRF check of the target, then sign and POST (the socket's lookup is guarded too)
 *   8. record attempt + new status (+ DLQ row if dead) in one transaction; then schedule the retry
 *      in Redis and tell the breaker how it went
 *
 * The skips are what make the consumer IDEMPOTENT. Redis problems in steps 4, 5 and 8 FAIL OPEN: we
 * deliver anyway (and log it), because PostgreSQL, not Redis, decides whether a delivery is done.
 */

export interface ProcessDeps {
  pool: Pool;
  redis: Redis;
  agent: Dispatcher;
  workerId: string;
  leaseMs: number;
  secretKey: Buffer;
  maxResponseBytes: number;
  retryPolicy: RetryPolicy;
  breaker: BreakerConfig;
  ssrf: SsrfOptions;
  logger?: Logger;
  /** Called when a Redis-backed check failed and we went ahead anyway (counted as a metric). */
  onFailOpen?: (component: 'breaker' | 'rate_limiter' | 'retry_schedule') => void;
  /** Clock in milliseconds and random source, injectable for tests. */
  now?: () => number;
  random?: Random;
}

export type SkipReason =
  | 'not_found' // no such delivery in this tenant (or a stale message for a deleted row)
  | 'already_delivered'
  | 'dead'
  | 'stale_round' // the delivery was replayed since this message was written
  | 'not_due' // a retry scheduled for later: an early duplicate message
  | 'not_claimable'; // another worker holds the lease, or the status changed under us

export type ProcessResult =
  | { kind: 'skipped'; reason: SkipReason; status?: DeliveryStatus }
  | { kind: 'parked' }
  | { kind: 'deferred'; reason: DeferReason; untilMs: number }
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
      nextAttemptAtMs: number | null;
      /** Event created to delivered (PostgreSQL clock), when this attempt delivered it. */
      e2eSeconds: number | null;
    };

/** Every HTTP call ends at least this long before the lease does. */
const LEASE_SAFETY_MARGIN_MS = 1_000;
const MIN_HTTP_TIMEOUT_MS = 1_000;
/** Workers' clocks may differ a little; a retry this close to due is treated as due. */
const DUE_TOLERANCE_MS = 1_000;
/** While a half-open probe is running, others check back after about this long. */
const HALF_OPEN_RECHECK_MS = 1_000;
/** An endpoint without a usable signing secret is looked at again after this long. */
export const SECRET_RECHECK_MS = 5 * 60_000;

export async function processDeliveryMessage(
  deps: ProcessDeps,
  message: DeliveryMessage,
): Promise<ProcessResult> {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;

  // 2. Postgres is the source of truth; the message is only a pointer.
  const ctx = await loadDeliveryContext(deps.pool, message.delivery_id, message.tenant_id);
  if (!ctx) return { kind: 'skipped', reason: 'not_found' };
  if (ctx.status === 'delivered') return { kind: 'skipped', reason: 'already_delivered' };
  if (ctx.status === 'dead') return { kind: 'skipped', reason: 'dead' };
  if (message.round < ctx.round) return { kind: 'skipped', reason: 'stale_round' };
  if (
    ctx.status === 'retrying' &&
    ctx.nextAttemptAt !== null &&
    ctx.nextAttemptAt.getTime() > now() + DUE_TOLERANCE_MS
  ) {
    return { kind: 'skipped', reason: 'not_due' };
  }

  // 3.
  if (ctx.endpointStatus === 'paused') {
    await parkDelivery(deps.pool, ctx.deliveryId, ctx.tenantId);
    return { kind: 'parked' };
  }

  const defer = async (reason: DeferReason, untilMs: number): Promise<ProcessResult> => {
    if (await deferDelivery(deps.pool, ctx.deliveryId, ctx.tenantId, untilMs, reason)) {
      await failOpen(deps, 'retry_schedule', () =>
        scheduleRetry(deps.redis, ctx.deliveryId, untilMs),
      );
    }
    return { kind: 'deferred', reason, untilMs };
  };

  // 4. Circuit breaker. Open = the receiver looks dead: do not call it, come back when it may be up.
  const breaker = await failOpen(deps, 'breaker', () =>
    breakerAllow(deps.redis, ctx.endpointId, deps.breaker),
  );
  if (breaker && !breaker.allowed) {
    const until = now() + (breaker.state === 'open' ? breaker.retryInMs : HALF_OPEN_RECHECK_MS);
    return defer('breaker_open', until + Math.round(random() * 500));
  }

  // 5. Token bucket shared by all workers. No token = wait for the next one (a small jitter spreads
  //    the waiters, so they do not all come back at the same millisecond).
  const token = await failOpen(deps, 'rate_limiter', () =>
    takeToken(deps.redis, ctx.endpointId, { ratePerSec: ctx.ratePerSec, burst: ctx.burst }),
  );
  if (token && !token.allowed) {
    return defer('rate_limited', now() + token.retryAfterMs + Math.round(random() * 100));
  }

  // Prepare before claiming, so a configuration problem does not burn one of the customer's attempts.
  // No usable secret (none active, or encrypted with another SECRET_ENC_KEY) does not fix itself in a
  // second, so it must not be an "unexpected" error: those are never committed and are redelivered
  // every second, which blocked EVERY delivery behind it on the same Kafka partition (found in M5).
  // Deferred instead: no attempt used, nothing lost, delivered once the secret or key is fixed.
  const secrets = await loadSigningSecrets(deps.pool, ctx.endpointId, ctx.tenantId, deps.secretKey);
  if (secrets === null) return defer('secret_unavailable', now() + SECRET_RECHECK_MS);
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

  // 7. SSRF check on EVERY delivery (DNS may have changed since registration). Blocked = a failed
  //    attempt without any network call.
  const started = performance.now();
  const target = await checkEndpointTarget(ctx.endpointUrl, deps.ssrf);
  let result: HttpAttemptResult;
  if (!target.ok) {
    const latencyMs = Math.round(performance.now() - started);
    result =
      target.kind === 'blocked'
        ? {
            outcome: 'ssrf_blocked',
            statusCode: null,
            latencyMs,
            errorClass: 'ssrf_blocked',
            responseSnippet: target.reason,
            retryAfter: null,
          }
        : {
            outcome: 'network_error',
            statusCode: null,
            latencyMs,
            errorClass: target.code,
            responseSnippet: null,
            retryAfter: null,
          };
  } else {
    const headers = buildWebhookHeaders({
      eventId: ctx.eventId,
      deliveryId: ctx.deliveryId,
      attemptNo: claim.attemptNo,
      body,
      secrets,
      nowSeconds: Math.floor(now() / 1000),
    });
    // The HTTP call always ends before our lease does, so a healthy worker never loses its lease.
    const timeoutMs = Math.max(
      MIN_HTTP_TIMEOUT_MS,
      Math.min(ctx.timeoutMs, deps.leaseMs - LEASE_SAFETY_MARGIN_MS),
    );
    result = await sendWebhook(deps.agent, {
      url: ctx.endpointUrl,
      headers,
      body,
      timeoutMs,
      maxResponseBytes: deps.maxResponseBytes,
    });
  }

  // 8.
  const recorded = await recordAttemptResult(deps.pool, {
    deliveryId: ctx.deliveryId,
    workerId: deps.workerId,
    claim,
    result,
    policy: deps.retryPolicy,
    nowMs: now(),
    random,
  });
  const dueAt = recorded.nextAttemptAtMs;
  if (recorded.status === 'retrying' && dueAt !== null) {
    // If this fails (or we crash right here), the row is `retrying` and overdue soon: the reconciler
    // re-enqueues it. Redis only speeds things up; it never decides.
    await failOpen(deps, 'retry_schedule', () => scheduleRetry(deps.redis, ctx.deliveryId, dueAt));
  }
  // An SSRF block says nothing about the receiver's health, so it does not move the breaker.
  if (result.outcome !== 'ssrf_blocked') {
    await failOpen(deps, 'breaker', () =>
      breakerRecord(deps.redis, ctx.endpointId, result.outcome === 'success', deps.breaker, random),
    );
  }

  return {
    kind: 'attempted',
    eventId: ctx.eventId,
    attemptNo: claim.attemptNo,
    outcome: result.outcome,
    statusCode: result.statusCode,
    latencyMs: result.latencyMs,
    status: recorded.status,
    leaseLost: recorded.leaseLost,
    nextAttemptAtMs: recorded.nextAttemptAtMs,
    e2eSeconds: recorded.e2eSeconds,
  };
}

/**
 * Runs a Redis-backed step. If Redis fails, logs it, reports it, and returns undefined so the caller
 * carries on as if the check had passed (fail open, BUILD_SPEC 5.8).
 */
async function failOpen<T>(
  deps: ProcessDeps,
  component: 'breaker' | 'rate_limiter' | 'retry_schedule',
  fn: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    deps.logger?.warn({ err, component }, 'redis unavailable: failing open');
    deps.onFailOpen?.(component);
    return undefined;
  }
}
