import {
  breakerSnapshots,
  query,
  RETRY_SCHEDULE_KEY,
  type Pool,
  type QueueSample,
  type Redis,
  type WorkerMetrics,
} from '@hookrelay/core';
import type { ProcessResult } from './process-message';
import type { ReconcileReport } from './reconciler';

/**
 * Turns what the worker did into Prometheus metrics (BUILD_SPEC 9). The delivery code itself knows
 * nothing about Prometheus: it returns a result, and these functions count it.
 */

/** Counts one handled Kafka message. Skips and parks are not counted: they are no-ops, not work. */
export function observeProcessResult(metrics: WorkerMetrics, result: ProcessResult): void {
  if (result.kind === 'deferred') {
    metrics.deferrals.inc({ reason: result.reason });
    return;
  }
  if (result.kind !== 'attempted') return;
  metrics.deliveryAttempts.inc({ outcome: result.outcome });
  metrics.attemptDuration.observe({ outcome: result.outcome }, result.latencyMs / 1000);
  if (result.status === 'dead') metrics.deadTotal.inc();
  if (result.status === 'delivered' && result.e2eSeconds !== null) {
    metrics.deliveryE2e.observe(result.e2eSeconds);
  }
}

/** Counts one reconciler run. An expired lease is also a finished attempt (outcome lease_expired). */
export function observeReconcile(metrics: WorkerMetrics, report: ReconcileReport): void {
  const repaired: [string, number][] = [
    ['expired_lease', report.expiredLeases],
    ['overdue_retry', report.retrying],
    ['stale_pending', report.pending],
    ['parked_release', report.released],
  ];
  for (const [reason, count] of repaired) {
    if (count > 0) metrics.reconciled.inc({ reason }, count);
  }
  if (report.expiredLeases > 0) {
    metrics.deliveryAttempts.inc({ outcome: 'lease_expired' }, report.expiredLeases);
  }
  if (report.dead > 0) metrics.deadTotal.inc(report.dead);
}

/**
 * Measures the queues at scrape time. Each source is read on its own, so a Redis outage leaves the
 * PostgreSQL values measured (and the other way round); an unreadable value is null.
 */
export async function sampleQueues(deps: {
  pool: Pool;
  redis: Redis;
  now?: () => number;
}): Promise<QueueSample> {
  const nowMs = (deps.now ?? Date.now)();
  const [retry, outbox, breakers] = await Promise.allSettled([
    sampleRetrySchedule(deps.redis, nowMs),
    sampleOutbox(deps.pool),
    countOpenBreakers(deps.pool, deps.redis),
  ]);
  return {
    retryQueueDepth: retry.status === 'fulfilled' ? retry.value.depth : null,
    retryLagSeconds: retry.status === 'fulfilled' ? retry.value.lagSeconds : null,
    outboxUnpublished: outbox.status === 'fulfilled' ? outbox.value.unpublished : null,
    outboxOldestAgeSeconds: outbox.status === 'fulfilled' ? outbox.value.oldestAgeSeconds : null,
    breakersOpen: breakers.status === 'fulfilled' ? breakers.value : null,
  };
}

/** ZCARD, plus the lowest score (the earliest due time; scores are due times in epoch ms). */
async function sampleRetrySchedule(
  redis: Redis,
  nowMs: number,
): Promise<{ depth: number; lagSeconds: number }> {
  const [depth, oldest] = await Promise.all([
    redis.zcard(RETRY_SCHEDULE_KEY),
    redis.zrange(RETRY_SCHEDULE_KEY, '0', '0', 'WITHSCORES'),
  ]);
  const dueMs = oldest[1] === undefined ? null : Number(oldest[1]);
  const lagSeconds = dueMs === null ? 0 : Math.max(0, nowMs - dueMs) / 1000;
  return { depth, lagSeconds };
}

/** One query on the partial index of unpublished rows; the age uses the database clock. */
async function sampleOutbox(
  pool: Pool,
): Promise<{ unpublished: number; oldestAgeSeconds: number }> {
  const [row] = await query<{ unpublished: number; oldest: number }>(
    pool,
    `SELECT count(*)::int AS unpublished,
            COALESCE(EXTRACT(EPOCH FROM now() - min(created_at)), 0)::float8 AS oldest
       FROM outbox
      WHERE published_at IS NULL`,
  );
  return { unpublished: row?.unpublished ?? 0, oldestAgeSeconds: Math.max(0, row?.oldest ?? 0) };
}

/**
 * Breaker state lives in Redis per endpoint; the endpoint list comes from PostgreSQL. One pipelined
 * HMGET per endpoint is fine for thousands of endpoints. At a much larger scale the breaker scripts
 * would also keep a Redis set of open breakers, and this would be one SCARD.
 */
async function countOpenBreakers(pool: Pool, redis: Redis): Promise<number> {
  const rows = await query<{ id: string }>(pool, 'SELECT id FROM endpoints');
  const snapshots = await breakerSnapshots(
    redis,
    rows.map((r) => r.id),
  );
  let open = 0;
  for (const snapshot of snapshots.values()) if (snapshot.state !== 'closed') open += 1;
  return open;
}
