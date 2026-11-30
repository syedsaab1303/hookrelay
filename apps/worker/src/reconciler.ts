import {
  backoffDelayMs,
  enqueueDeadLetter,
  enqueueDeliveries,
  query,
  scheduleRetry,
  withTransaction,
  type Logger,
  type Pool,
  type Random,
  type Redis,
  type RetryPolicy,
} from '@hookrelay/core';
import { startLoop, type Loop } from './retry-scheduler';

/**
 * The reconciler (BUILD_SPEC 5.9): a self-healing loop that rebuilds lost work FROM POSTGRESQL.
 * Kafka messages and Redis entries can be lost (broker restart, Redis flush, a crash between two
 * steps); the database rows cannot. Every ~15 s, in bounded batches:
 *
 *   1. in_flight with an expired lease (the worker died mid-delivery): close the attempt as
 *      `lease_expired` (it counts), then `retrying` with backoff, or `dead` if the round is used up
 *   2. retrying and overdue by more than a grace period (its Redis entry or Kafka message was lost):
 *      re-enqueue through the outbox, reason "reconcile"
 *   3. pending for longer than a grace period (its Kafka message was lost): re-enqueue
 *      (2 and 3: a repeat for the same row waits 2x as long as the one before, see reenqueue)
 *   4. parked although its endpoint is active again: release (reason "release")
 *
 * Every SELECT uses FOR UPDATE SKIP LOCKED, so several workers can run it at once without doing the
 * same row twice. Batches are picked in a CTE (evaluated once), so the batch size is a hard limit. Duplicates it might still cause are harmless: the lease and the status checks
 * stop a second attempt (BUILD_SPEC 5.3).
 */

export interface ReconcilerDeps {
  pool: Pool;
  redis: Redis;
  policy: RetryPolicy;
  batchSize: number;
  /** How overdue a `retrying` row must be before we assume its schedule entry is lost (30 s). */
  retryGraceMs: number;
  /** How old a `pending` row must be before we assume its Kafka message is lost (2 min). */
  pendingGraceMs: number;
  random?: Random;
  now?: () => number;
  /** Tests limit the scan to one tenant, so other tests' rows are left alone. */
  tenantId?: string;
}

export interface ReconcileReport {
  expiredLeases: number;
  dead: number;
  retrying: number;
  pending: number;
  released: number;
}

export async function reconcileOnce(deps: ReconcilerDeps): Promise<ReconcileReport> {
  const expired = await reconcileExpiredLeases(deps);
  const retrying = await reenqueue(deps, 'retrying');
  const pending = await reenqueue(deps, 'pending');
  const released = await releaseParked(deps);
  return { expiredLeases: expired.total, dead: expired.dead, retrying, pending, released };
}

const tenantFilter = (alias: string, param: string) =>
  `($${param}::uuid IS NULL OR ${alias}.tenant_id = $${param}::uuid)`;

/** Rule 1. */
async function reconcileExpiredLeases(
  deps: ReconcilerDeps,
): Promise<{ total: number; dead: number }> {
  const now = deps.now ?? Date.now;
  const toSchedule: { id: string; dueAt: number }[] = [];
  let dead = 0;

  const total = await withTransaction(deps.pool, async (client) => {
    const rows = await query<{ id: string; round_attempts: number }>(
      client,
      `SELECT d.id, d.round_attempts
         FROM deliveries d
        WHERE d.status = 'in_flight' AND d.lease_expires_at < now() AND ${tenantFilter('d', '2')}
        ORDER BY d.lease_expires_at
        LIMIT $1
          FOR UPDATE SKIP LOCKED`,
      [deps.batchSize, deps.tenantId ?? null],
    );
    for (const row of rows) {
      await query(
        client,
        `UPDATE delivery_attempts
            SET outcome = 'lease_expired', error_class = 'lease_expired', finished_at = now()
          WHERE delivery_id = $1 AND outcome = 'in_flight'`,
        [row.id],
      );
      if (row.round_attempts >= deps.policy.maxAttempts) {
        await query(
          client,
          `UPDATE deliveries
              SET status = 'dead', dead_at = now(), last_error = 'lease_expired', next_attempt_at = NULL,
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
            WHERE id = $1`,
          [row.id],
        );
        await enqueueDeadLetter(client, row.id);
        dead += 1;
      } else {
        const dueAt =
          now() + backoffDelayMs(Math.max(1, row.round_attempts), deps.policy, deps.random);
        await query(
          client,
          `UPDATE deliveries
              SET status = 'retrying', last_error = 'lease_expired',
                  next_attempt_at = to_timestamp($2::double precision / 1000),
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
            WHERE id = $1`,
          [row.id, dueAt],
        );
        toSchedule.push({ id: row.id, dueAt });
      }
    }
    return rows.length;
  });

  // After the commit. If Redis is down, rule 2 picks these up once they are overdue.
  for (const item of toSchedule) {
    await scheduleRetry(deps.redis, item.id, item.dueAt).catch(() => {});
  }
  return { total, dead };
}

/** Repeats for one row wait grace, 2x, 4x ... and at most 2^5 = 32x the grace (ADR-056). */
export const MAX_REQUEUE_DOUBLINGS = 5;

/**
 * Rules 2 and 3. The row's timestamp is moved to now in the same transaction, so the next run does
 * not enqueue it again while the message is still on its way.
 *
 * Each repeat for the same row waits twice as long (requeue_count, ADR-056). A row that only waits
 * its turn in a long Kafka backlog looks exactly like one whose message was lost; re-enqueueing it
 * every grace period added a copy per row per period and made the backlog longer still (17,095 extra
 * messages in two minutes, found by `pnpm chaos:kill-worker`). The worker resets the count.
 */
async function reenqueue(deps: ReconcilerDeps, status: 'retrying' | 'pending'): Promise<number> {
  const graceMs = status === 'retrying' ? deps.retryGraceMs : deps.pendingGraceMs;
  const grace = `make_interval(secs => $2::double precision / 1000)`;
  const wait = `make_interval(secs => $2::double precision / 1000 * power(2, least(d.requeue_count, ${MAX_REQUEUE_DOUBLINGS})))`;
  // retrying: overdue = next_attempt_at too far in the past (NULL counts: rows from before M3).
  // pending: stale = not touched for a while.
  // The plain "< now() - grace" first: necessary anyway (2^n >= 1) and it can use the partial index.
  const condition =
    status === 'retrying'
      ? `(d.next_attempt_at IS NULL OR (d.next_attempt_at < now() - ${grace} AND d.next_attempt_at < now() - ${wait}))`
      : `d.updated_at < now() - ${grace} AND d.updated_at < now() - ${wait}`;
  const touch =
    status === 'retrying'
      ? 'next_attempt_at = now(), updated_at = now(), requeue_count = requeue_count + 1'
      : 'updated_at = now(), requeue_count = requeue_count + 1';

  return withTransaction(deps.pool, async (client) => {
    const rows = await query<{ id: string }>(
      client,
      `WITH picked AS (
         SELECT d.id FROM deliveries d
          WHERE d.status = '${status}' AND ${condition} AND ${tenantFilter('d', '3')}
          ORDER BY d.updated_at
          LIMIT $1
            FOR UPDATE SKIP LOCKED
       )
       UPDATE deliveries SET ${touch}
         FROM picked
        WHERE deliveries.id = picked.id
        RETURNING deliveries.id`,
      [deps.batchSize, graceMs, deps.tenantId ?? null],
    );
    const ids = rows.map((r) => r.id);
    await enqueueDeliveries(client, ids, 'reconcile');
    return ids.length;
  });
}

/** Rule 4 (also covers a resume whose release batch did not cover every parked delivery). */
export async function releaseParked(
  deps: Pick<ReconcilerDeps, 'pool' | 'batchSize' | 'tenantId'> & { endpointId?: string },
): Promise<number> {
  return withTransaction(deps.pool, async (client) => {
    const rows = await query<{ id: string }>(
      client,
      `WITH picked AS (
         SELECT d.id FROM deliveries d
           JOIN endpoints e ON e.id = d.endpoint_id
          WHERE d.status = 'parked' AND e.status = 'active'
            AND ${tenantFilter('d', '2')}
            AND ($3::uuid IS NULL OR d.endpoint_id = $3::uuid)
          ORDER BY d.created_at
          LIMIT $1
            FOR UPDATE OF d SKIP LOCKED
       )
       UPDATE deliveries SET status = 'pending', updated_at = now()
         FROM picked
        WHERE deliveries.id = picked.id
        RETURNING deliveries.id`,
      [deps.batchSize, deps.tenantId ?? null, deps.endpointId ?? null],
    );
    const ids = rows.map((r) => r.id);
    await enqueueDeliveries(client, ids, 'release');
    return ids.length;
  });
}

export function startReconciler(
  deps: ReconcilerDeps & {
    logger: Logger;
    intervalMs: number;
    /** Called after every run (the worker counts it as metrics). */
    onReport?: (report: ReconcileReport) => void;
  },
): Loop {
  const logger = deps.logger.child({ loop: 'reconciler' });
  return startLoop(
    async () => {
      const report = await reconcileOnce(deps);
      deps.onReport?.(report);
      const changed = Object.values(report).some((n) => n > 0);
      if (changed) logger.info(report, 'reconciler repaired deliveries');
      const fullBatch = Object.values(report).some((n) => n >= deps.batchSize);
      return fullBatch ? 0 : deps.intervalMs;
    },
    { logger, errorDelayMs: deps.intervalMs, what: 'reconciler run failed; will try again' },
  );
}
