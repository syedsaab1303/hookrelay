import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  breakerKey,
  createRedis,
  query,
  RETRY_SCHEDULE_KEY,
  scheduleRetry,
  type Pool,
  type Redis,
} from '@hookrelay/core';
import { sampleQueues } from '../src/metrics';
import { createFixture, integrationPool } from './fixtures';

/**
 * Integration: the queue gauges measured from real PostgreSQL and Redis. This file has its own Redis
 * prefix (so it sees only its own retry schedule and breakers) and its own outbox topic (no relay
 * of another test publishes these rows). Other tests' outbox rows are visible, so the outbox checks
 * are lower bounds.
 */
describe('sampleQueues', () => {
  let pool: Pool;
  let redis: Redis;
  const prefix = `test-metrics-${process.pid}-${Date.now()}:`;
  const topic = `test.metrics.${Date.now()}`;

  beforeAll(() => {
    pool = integrationPool();
    redis = createRedis(process.env['REDIS_URL'] ?? '', { onError: () => {}, keyPrefix: prefix });
  });

  afterAll(async () => {
    await query(pool, 'DELETE FROM outbox WHERE topic = $1', [topic]);
    const raw = createRedis(process.env['REDIS_URL'] ?? '', { onError: () => {} });
    const keys = await raw.keys(`${prefix}*`);
    if (keys.length > 0) await raw.del(...keys);
    await raw.quit();
    await redis.quit();
    await pool.end();
  });

  it('retry schedule: depth, and lag = how long the oldest due retry has been waiting', async () => {
    const now = Date.now();
    await scheduleRetry(redis, 'd-overdue', now - 5_000);
    await scheduleRetry(redis, 'd-later', now + 60_000);

    const sample = await sampleQueues({ pool, redis, now: () => now });

    expect(sample.retryQueueDepth).toBe(2);
    expect(sample.retryLagSeconds).toBeCloseTo(5, 3);
  });

  it('retry lag is 0 when nothing is overdue', async () => {
    const now = Date.now();
    await redis.zrem(RETRY_SCHEDULE_KEY, 'd-overdue');

    const sample = await sampleQueues({ pool, redis, now: () => now });

    expect(sample.retryQueueDepth).toBe(1);
    expect(sample.retryLagSeconds).toBe(0);
  });

  it('outbox: unpublished rows and the age of the oldest one (published rows do not count)', async () => {
    for (let i = 0; i < 3; i += 1) {
      await query(
        pool,
        `INSERT INTO outbox (topic, key, payload, created_at)
         VALUES ($1, 'k', '{}'::jsonb, now() - interval '2 hours')`,
        [topic],
      );
    }
    await query(
      pool,
      `INSERT INTO outbox (topic, key, payload, created_at, published_at)
       VALUES ($1, 'k', '{}'::jsonb, now() - interval '3 days', now())`,
      [topic],
    );

    const sample = await sampleQueues({ pool, redis });

    expect(sample.outboxUnpublished).toBeGreaterThanOrEqual(3);
    expect(sample.outboxOldestAgeSeconds).toBeGreaterThanOrEqual(2 * 3600 - 5);
    // The published 3-day-old row is not "oldest unpublished" (unless older junk is lying around).
    const [{ older } = { older: 0 }] = await query<{ older: number }>(
      pool,
      `SELECT count(*)::int AS older FROM outbox
        WHERE published_at IS NULL AND created_at < now() - interval '2 days'`,
    );
    if (older === 0) expect(sample.outboxOldestAgeSeconds).toBeLessThan(2 * 86_400);
  });

  it('breakers: counts endpoints whose breaker is open or half-open, not closed or unknown ones', async () => {
    const open = await createFixture(pool);
    const halfOpen = await createFixture(pool);
    const closed = await createFixture(pool);
    await createFixture(pool); // no breaker hash at all = closed
    await redis.hset(
      breakerKey(open.endpointId),
      'state',
      'open',
      'open_until',
      Date.now() + 30_000,
    );
    await redis.hset(breakerKey(halfOpen.endpointId), 'state', 'half_open');
    await redis.hset(breakerKey(closed.endpointId), 'state', 'closed', 'failures', 2);

    const sample = await sampleQueues({ pool, redis });

    expect(sample.breakersOpen).toBe(2);
  });

  it('Redis down: the Redis values are unknown (null), the PostgreSQL ones are still measured', async () => {
    const deadRedis = createRedis('redis://127.0.0.1:1', { onError: () => {} });
    try {
      const sample = await sampleQueues({ pool, redis: deadRedis });
      expect(sample.retryQueueDepth).toBeNull();
      expect(sample.retryLagSeconds).toBeNull();
      expect(sample.breakersOpen).toBeNull();
      expect(sample.outboxUnpublished).toBeGreaterThanOrEqual(3);
    } finally {
      deadRedis.disconnect();
    }
  });
});
