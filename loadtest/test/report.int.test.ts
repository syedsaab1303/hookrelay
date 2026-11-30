import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { createPool, query, type Pool } from '@hookrelay/core';
import { deliveryStats } from '../src/report';

/**
 * End-to-end delivery latency comes from PostgreSQL (BUILD_SPEC 10.4): delivered_at - events.created_at,
 * both on the database clock. Rows are written with known timestamps, so the percentiles are exact.
 */
describe('deliveryStats', () => {
  let pool: Pool;

  beforeAll(() => {
    const url = process.env['DATABASE_URL'];
    if (!url) throw new Error('DATABASE_URL must be set for integration tests');
    pool = createPool(url, { applicationName: 'hookrelay-test', onError: () => {} });
  });

  afterAll(async () => {
    await pool.end();
  });

  async function tenant(): Promise<{ tenantId: string; endpointId: string }> {
    const [t] = await query<{ id: string }>(
      pool,
      `INSERT INTO tenants (name) VALUES ('load report') RETURNING id`,
    );
    const [e] = await query<{ id: string }>(
      pool,
      `INSERT INTO endpoints (tenant_id, url) VALUES ($1, 'https://example.com/hook') RETURNING id`,
      [t?.id],
    );
    return { tenantId: t?.id ?? '', endpointId: e?.id ?? '' };
  }

  /** An event of `step` created at base + createdS, delivered `latencyS` later (null = not yet). */
  async function delivery(
    t: { tenantId: string; endpointId: string },
    step: string,
    createdS: number,
    latencyS: number | null,
  ): Promise<void> {
    const base = '2026-11-30T10:00:00Z';
    const [event] = await query<{ id: string }>(
      pool,
      `INSERT INTO events (tenant_id, type, payload, created_at)
       VALUES ($1, 'load.0', jsonb_build_object('step', $2::text), $3::timestamptz + make_interval(secs => $4))
       RETURNING id`,
      [t.tenantId, step, base, createdS],
    );
    await query(
      pool,
      `INSERT INTO deliveries (tenant_id, event_id, endpoint_id, status, delivered_at)
       VALUES ($1, $2, $3, $4,
               CASE WHEN $5::float8 IS NULL THEN NULL
                    ELSE $6::timestamptz + make_interval(secs => $7 + $5::float8) END)`,
      [
        t.tenantId,
        event?.id,
        t.endpointId,
        latencyS === null ? 'pending' : 'delivered',
        latencyS,
        base,
        createdS,
      ],
    );
  }

  it('percentiles, throughput and drain time of one step', async () => {
    const t = await tenant();
    // Ten events, one per second (0..9 s), delivered 1..10 s after they were created.
    for (let i = 0; i < 10; i++) await delivery(t, 's50', i, i + 1);
    // Another step's rows are not counted.
    await delivery(t, 's100', 0, 100);

    const stats = await deliveryStats(pool, t.tenantId, 's50');
    expect(stats).toMatchObject({ events: 10, deliveries: 10, delivered: 10, maxS: 10 });
    // percentile_cont interpolates: over 1..10, p50 = 5.5, p95 = 9.55, p99 = 9.91.
    expect(stats.p50S).toBeCloseTo(5.5, 6);
    expect(stats.p95S).toBeCloseTo(9.55, 6);
    expect(stats.p99S).toBeCloseTo(9.91, 6);
    // First event at 0 s, last delivery at 9 + 10 = 19 s: 10 deliveries in 19 s.
    expect(stats.deliveredPerS).toBeCloseTo(10 / 19, 6);
    // The last event was created at 9 s, the last delivery happened at 19 s.
    expect(stats.drainS).toBeCloseTo(10, 6);
  });

  it('undelivered rows are counted but have no latency', async () => {
    const t = await tenant();
    await delivery(t, 'partial', 0, 2);
    await delivery(t, 'partial', 1, null);

    expect(await deliveryStats(pool, t.tenantId, 'partial')).toMatchObject({
      events: 2,
      deliveries: 2,
      delivered: 1,
      p50S: 2,
      maxS: 2,
    });
  });

  it('a step with no rows has nulls, not zeros', async () => {
    const t = await tenant();
    expect(await deliveryStats(pool, t.tenantId, 'none')).toEqual({
      events: 0,
      deliveries: 0,
      delivered: 0,
      p50S: null,
      p95S: null,
      p99S: null,
      maxS: null,
      deliveredPerS: null,
      drainS: null,
    });
  });
});
