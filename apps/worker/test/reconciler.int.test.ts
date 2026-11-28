import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  createRedis,
  query,
  RETRY_SCHEDULE_KEY,
  scheduleRetry,
  TOPICS,
  type Pool,
  type Redis,
  type RetryPolicy,
} from '@hookrelay/core';
import { claimDelivery } from '../src/lease';
import { reconcileOnce, releaseParked, type ReconcilerDeps } from '../src/reconciler';
import { runSchedulerOnce } from '../src/retry-scheduler';
import {
  attemptRows,
  createFixture,
  deliveryRow,
  extraDelivery,
  integrationPool,
  type Fixture,
} from './fixtures';

/**
 * Retry scheduler and reconciler against real PostgreSQL and Redis. Every reconciler call is limited
 * to one fixture's tenant, so rows left by other tests are not touched.
 */
describe('retry scheduler + reconciler', () => {
  let pool: Pool;
  let redis: Redis;
  const prefix = `test-reconcile-${Date.now()}:`;
  const policy: RetryPolicy = { baseMs: 1_000, capMs: 20_000, maxAttempts: 3 };

  beforeAll(() => {
    pool = integrationPool();
    redis = createRedis(process.env['REDIS_URL'] ?? '', { onError: () => {}, keyPrefix: prefix });
  });

  afterAll(async () => {
    const keys = await redis.keys('*');
    if (keys.length > 0) await redis.del(...keys.map((k) => k.slice(prefix.length)));
    await redis.quit();
    await pool.end();
  });

  const reconcilerFor = (f: Fixture, overrides: Partial<ReconcilerDeps> = {}): ReconcilerDeps => ({
    pool,
    redis,
    policy,
    batchSize: 100,
    retryGraceMs: 30_000,
    pendingGraceMs: 120_000,
    tenantId: f.tenantId,
    ...overrides,
  });

  /** Outbox rows written for one delivery, oldest first. */
  const outboxFor = (deliveryId: string) =>
    query<{ topic: string; reason: string | null; round: number | null }>(
      pool,
      `SELECT topic, payload->>'reason' AS reason, (payload->>'round')::int AS round
         FROM outbox WHERE payload->>'delivery_id' = $1 ORDER BY id`,
      [deliveryId],
    );

  describe('scheduler', () => {
    it('due retries go back to Kafka through the outbox (reason retry); later ones stay', async () => {
      const due = await createFixture(pool, { deliveryStatus: 'retrying' });
      const later = await extraDelivery(pool, due);
      await query(pool, `UPDATE deliveries SET status = 'retrying' WHERE id = $1`, [
        later.deliveryId,
      ]);
      await redis.del(RETRY_SCHEDULE_KEY);
      await scheduleRetry(redis, due.deliveryId, Date.now() - 10);
      await scheduleRetry(redis, later.deliveryId, Date.now() + 60_000);

      expect(await runSchedulerOnce({ pool, redis, batchSize: 100 })).toEqual({
        popped: 1,
        enqueued: 1,
      });

      expect(await outboxFor(due.deliveryId)).toEqual([
        { topic: TOPICS.deliveries, reason: 'retry', round: 1 },
      ]);
      expect(await outboxFor(later.deliveryId)).toEqual([]);
      expect(await redis.zrange(RETRY_SCHEDULE_KEY, '0', '-1')).toEqual([later.deliveryId]);
    });

    it('a popped id that is no longer retrying (delivered meanwhile) is dropped', async () => {
      const f = await createFixture(pool, { deliveryStatus: 'delivered' });
      await redis.del(RETRY_SCHEDULE_KEY);
      await scheduleRetry(redis, f.deliveryId, 0);
      expect(await runSchedulerOnce({ pool, redis, batchSize: 100 })).toEqual({
        popped: 1,
        enqueued: 0,
      });
      expect(await outboxFor(f.deliveryId)).toEqual([]);
    });
  });

  describe('reconciler', () => {
    it('rule 1: an expired lease (crashed worker) -> attempt lease_expired, delivery retrying + scheduled', async () => {
      const f = await createFixture(pool);
      await claimDelivery(pool, { deliveryId: f.deliveryId, workerId: 'crashed', leaseMs: 60_000 });
      await query(
        pool,
        `UPDATE deliveries SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
        [f.deliveryId],
      );

      const report = await reconcileOnce(reconcilerFor(f));

      expect(report).toMatchObject({ expiredLeases: 1, dead: 0 });
      expect(await deliveryRow(pool, f.deliveryId)).toMatchObject({
        status: 'retrying',
        lease_owner: null,
        last_error: 'lease_expired',
        attempt_count: 1,
      });
      expect((await attemptRows(pool, f.deliveryId))[0]).toMatchObject({
        outcome: 'lease_expired',
      });
      expect(await redis.zscore(RETRY_SCHEDULE_KEY, f.deliveryId)).not.toBeNull();
    });

    it('rule 1: an expired lease on the LAST attempt of the round -> dead + DLQ row (a poison payload stops)', async () => {
      const f = await createFixture(pool);
      await query(
        pool,
        `UPDATE deliveries SET round_attempts = 2, attempt_count = 2 WHERE id = $1`,
        [f.deliveryId],
      );
      await claimDelivery(pool, { deliveryId: f.deliveryId, workerId: 'crashed', leaseMs: 60_000 });
      await query(
        pool,
        `UPDATE deliveries SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
        [f.deliveryId],
      );

      expect(await reconcileOnce(reconcilerFor(f))).toMatchObject({ expiredLeases: 1, dead: 1 });
      expect((await deliveryRow(pool, f.deliveryId)).status).toBe('dead');
      expect((await outboxFor(f.deliveryId)).map((r) => r.topic)).toEqual([TOPICS.deliveriesDlq]);
    });

    it('rule 2: REDIS FLUSHED -> an overdue retrying row is re-enqueued from Postgres (reason reconcile)', async () => {
      const f = await createFixture(pool, { deliveryStatus: 'retrying' });
      await query(
        pool,
        `UPDATE deliveries SET next_attempt_at = now() - interval '1 minute' WHERE id = $1`,
        [f.deliveryId],
      );
      await scheduleRetry(redis, f.deliveryId, Date.now() - 60_000);
      await redis.del(RETRY_SCHEDULE_KEY); // the schedule is gone

      expect(await reconcileOnce(reconcilerFor(f))).toMatchObject({ retrying: 1 });
      expect(await outboxFor(f.deliveryId)).toEqual([
        { topic: TOPICS.deliveries, reason: 'reconcile', round: 1 },
      ]);

      // Not enqueued again on the next run: its timestamp was moved to now.
      expect(await reconcileOnce(reconcilerFor(f))).toMatchObject({ retrying: 0 });
      expect(await outboxFor(f.deliveryId)).toHaveLength(1);
    });

    it('rule 2: a retrying row that is overdue by less than the grace period is left to the scheduler', async () => {
      const f = await createFixture(pool, { deliveryStatus: 'retrying' });
      await query(
        pool,
        `UPDATE deliveries SET next_attempt_at = now() - interval '5 seconds' WHERE id = $1`,
        [f.deliveryId],
      );
      expect(await reconcileOnce(reconcilerFor(f))).toMatchObject({ retrying: 0 });
    });

    it('rule 3: a pending row whose Kafka message was lost is re-enqueued after the grace period', async () => {
      const f = await createFixture(pool);
      const fresh = await extraDelivery(pool, f);
      await query(
        pool,
        `UPDATE deliveries SET updated_at = now() - interval '10 minutes' WHERE id = $1`,
        [f.deliveryId],
      );

      expect(await reconcileOnce(reconcilerFor(f))).toMatchObject({ pending: 1 });
      expect(await outboxFor(f.deliveryId)).toEqual([
        { topic: TOPICS.deliveries, reason: 'reconcile', round: 1 },
      ]);
      expect(await outboxFor(fresh.deliveryId)).toEqual([]); // young: its message is probably on the way
    });

    it('rule 4: parked deliveries of an endpoint that is active again are released', async () => {
      const f = await createFixture(pool, { deliveryStatus: 'parked', endpointStatus: 'active' });
      const stillPaused = await createFixture(pool, {
        deliveryStatus: 'parked',
        endpointStatus: 'paused',
      });

      expect(await reconcileOnce(reconcilerFor(f))).toMatchObject({ released: 1 });
      expect((await deliveryRow(pool, f.deliveryId)).status).toBe('pending');
      expect(await outboxFor(f.deliveryId)).toEqual([
        { topic: TOPICS.deliveries, reason: 'release', round: 1 },
      ]);

      expect(await releaseParked({ pool, batchSize: 100, tenantId: stillPaused.tenantId })).toBe(0);
      expect((await deliveryRow(pool, stillPaused.deliveryId)).status).toBe('parked');
    });

    it('two reconcilers at once never repair the same row twice (SKIP LOCKED)', async () => {
      const f = await createFixture(pool, { deliveryStatus: 'retrying' });
      const more = [
        await extraDelivery(pool, f),
        await extraDelivery(pool, f),
        await extraDelivery(pool, f),
      ];
      const ids = [f.deliveryId, ...more.map((m) => m.deliveryId)];
      await query(
        pool,
        `UPDATE deliveries SET status = 'retrying', next_attempt_at = NULL WHERE id = ANY ($1::uuid[])`,
        [ids],
      );

      const reports = await Promise.all([
        reconcileOnce(reconcilerFor(f)),
        reconcileOnce(reconcilerFor(f)),
      ]);

      expect(reports.reduce((sum, r) => sum + r.retrying, 0)).toBe(4);
      for (const id of ids) expect(await outboxFor(id)).toHaveLength(1);
    });
  });
});
