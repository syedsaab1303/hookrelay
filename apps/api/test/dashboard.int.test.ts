import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { breakerKey, query, type Pool, type Redis } from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import {
  bearer,
  buildIntegrationApp,
  createTestTenant,
  integrationPool,
  integrationRedis,
  type TestTenant,
} from './helpers';

/**
 * M5 API for the dashboard: GET /v1/stats (Overview screen), GET /v1/audit-log (Settings screen) and
 * `defer_reason` on deliveries (the "why delayed?" chip). Real PostgreSQL and Redis (private prefix).
 */
describe('dashboard API', () => {
  let pool: Pool;
  let redis: Redis;
  let app: FastifyInstance;
  let t: TestTenant;
  let other: TestTenant;
  let endpointId: string;
  let d: [string, string, string, string];

  beforeAll(async () => {
    pool = integrationPool();
    redis = integrationRedis();
    app = buildIntegrationApp(pool, integrationRedis());
    t = await createTestTenant(pool, 'dashboard');
    other = await createTestTenant(pool, 'dashboard-other');
    endpointId = await newEndpoint(t);
    d = [await delivery(t), await delivery(t), await delivery(t), await delivery(t)];

    // Known attempts. Latencies 100, 200, 300, 400 -> p50 250, p95 385, p99 397 (linear interpolation).
    await attempt(d[0], 1, 'http_error', { status: 500, latency: 9_999, ago: '25 hours' }); // too old
    await attempt(d[0], 2, 'success', { status: 200, latency: 100, ago: '2 minutes' });
    await attempt(d[1], 1, 'success', { status: 200, latency: 200, ago: '2 minutes' });
    await attempt(d[2], 1, 'http_error', { status: 500, latency: 300, ago: '2 minutes' });
    await attempt(d[3], 1, 'timeout', { latency: 400, error: 'timeout', ago: '1 minute' });
    await attempt(d[3], 2, 'in_flight', { ago: '10 seconds' }); // not finished: not counted

    await setStatus(d[0], 'delivered');
    await setStatus(d[1], 'delivered');
    await setStatus(d[2], 'dead');
    await query(
      pool,
      `UPDATE deliveries SET status = 'retrying', defer_reason = 'breaker_open',
              next_attempt_at = now() + interval '30 seconds' WHERE id = $1`,
      [d[3]],
    );
    // An event older than the 24 h window.
    await query(
      pool,
      `INSERT INTO events (tenant_id, type, payload, created_at)
       VALUES ($1, 'order.old', '{}', now() - interval '25 hours')`,
      [t.id],
    );
    await redis.hset(breakerKey(endpointId), 'state', 'open', 'open_until', Date.now() + 60_000);

    // The other tenant has activity too; none of it may show up in t's numbers.
    const otherEndpoint = await newEndpoint(other);
    const otherDelivery = await delivery(other);
    await attempt(otherDelivery, 1, 'http_error', { status: 503, latency: 50, ago: '1 minute' });
    await redis.hset(breakerKey(otherEndpoint), 'state', 'open', 'open_until', Date.now() + 60_000);
  });

  afterAll(async () => {
    await app.close();
    await redis.quit();
    await pool.end();
  });

  const get = (url: string, key: string) =>
    app.inject({ method: 'GET', url, headers: bearer(key) });

  async function newEndpoint(tenant: TestTenant): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/endpoints',
      headers: bearer(tenant.keys.operator),
      payload: { url: 'https://hooks.customer.example/in' },
    });
    expect(res.statusCode).toBe(201);
    return res.json<{ id: string }>().id;
  }

  /** One event -> one delivery (each test tenant has exactly one endpoint). */
  async function delivery(tenant: TestTenant): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: bearer(tenant.keys.ingest),
      payload: { type: 'order.created', payload: { n: 1 } },
    });
    expect(res.statusCode).toBe(202);
    const [row] = await query<{ id: string }>(
      pool,
      'SELECT id FROM deliveries WHERE event_id = $1',
      [res.json<{ event_id: string }>().event_id],
    );
    if (!row) throw new Error('delivery not created');
    return row.id;
  }

  async function attempt(
    deliveryId: string,
    attemptNo: number,
    outcome: string,
    o: { status?: number; latency?: number; error?: string; ago: string },
  ): Promise<void> {
    await query(
      pool,
      `INSERT INTO delivery_attempts
         (delivery_id, tenant_id, attempt_no, round, outcome, status_code, latency_ms, error_class,
          started_at, finished_at)
       SELECT id, tenant_id, $2, 1, $3, $4, $5, $6, now() - $7::interval,
              CASE WHEN $3 = 'in_flight' THEN NULL ELSE now() - $7::interval END
         FROM deliveries WHERE id = $1`,
      [deliveryId, attemptNo, outcome, o.status ?? null, o.latency ?? null, o.error ?? null, o.ago],
    );
  }

  const setStatus = (id: string, status: string) =>
    query(pool, 'UPDATE deliveries SET status = $2 WHERE id = $1', [id, status]);

  describe('GET /v1/stats', () => {
    interface Stats {
      events_24h: number;
      deliveries: Record<string, number>;
      attempts_24h: { finished: number; succeeded: number; failed: number; success_rate: number };
      latency_ms_24h: { p50: number | null; p95: number | null; p99: number | null };
      breakers: Record<string, number>;
      per_minute: { minute: string; succeeded: number; failed: number }[];
      latest_failures: { delivery_id: string; endpoint_id: string; outcome: string }[];
    }

    it('counts the last 24 h of this tenant only: events, attempts, success rate, latency', async () => {
      const res = await get('/v1/stats', t.keys.viewer);
      expect(res.statusCode).toBe(200);
      const stats = res.json<Stats>();

      expect(stats.events_24h).toBe(4);
      expect(stats.deliveries).toEqual({
        pending: 0,
        in_flight: 0,
        retrying: 1,
        delivered: 2,
        dead: 1,
        parked: 0,
      });
      expect(stats.attempts_24h).toEqual({
        finished: 4,
        succeeded: 2,
        failed: 2,
        success_rate: 0.5,
      });
      expect(stats.latency_ms_24h).toEqual({ p50: 250, p95: 385, p99: 397 });
      expect(stats.breakers).toEqual({ closed: 0, open: 1, half_open: 0, unknown: 0 });
    });

    it('per_minute has 60 one-minute buckets, oldest first, with the attempts of the last hour', async () => {
      const stats = (await get('/v1/stats', t.keys.viewer)).json<Stats>();
      expect(stats.per_minute).toHaveLength(60);
      const minutes = stats.per_minute.map((m) => Date.parse(m.minute));
      for (let i = 1; i < minutes.length; i++) {
        expect((minutes[i] ?? 0) - (minutes[i - 1] ?? 0)).toBe(60_000);
      }
      const sum = (key: 'succeeded' | 'failed') =>
        stats.per_minute.reduce((total, m) => total + m[key], 0);
      expect(sum('succeeded')).toBe(2);
      expect(sum('failed')).toBe(2);
    });

    it('latest_failures: newest first, failed attempts only, with the delivery and endpoint', async () => {
      const stats = (await get('/v1/stats', t.keys.viewer)).json<Stats>();
      expect(stats.latest_failures).toEqual([
        expect.objectContaining({ delivery_id: d[3], endpoint_id: endpointId, outcome: 'timeout' }),
        expect.objectContaining({
          delivery_id: d[2],
          endpoint_id: endpointId,
          outcome: 'http_error',
        }),
      ]);
    });

    it('another tenant sees only its own numbers; ingest keys cannot read stats', async () => {
      const stats = (await get('/v1/stats', other.keys.admin)).json<Stats>();
      expect(stats.events_24h).toBe(1);
      expect(stats.attempts_24h.finished).toBe(1);
      expect(stats.latest_failures.map((f) => f.delivery_id)).not.toContain(d[3]);

      expect((await get('/v1/stats', t.keys.ingest)).statusCode).toBe(403);
    });
  });

  describe('defer_reason on deliveries', () => {
    it('detail and list show why a retrying delivery waits without a failed attempt', async () => {
      const detail = await get(`/v1/deliveries/${d[3]}`, t.keys.viewer);
      expect(detail.json()).toMatchObject({ status: 'retrying', defer_reason: 'breaker_open' });

      const list = await get('/v1/deliveries?status=delivered', t.keys.viewer);
      const rows = list.json<{ data: { defer_reason: string | null }[] }>().data;
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.defer_reason === null)).toBe(true);
    });
  });

  describe('GET /v1/audit-log', () => {
    interface AuditPage {
      data: {
        id: string;
        actor_key_id: string | null;
        actor_role: string | null;
        action: string;
        target_type: string | null;
        target_id: string | null;
        details: Record<string, unknown> | null;
        created_at: string;
      }[];
      next_cursor: string | null;
    }

    it('admin sees who did what, newest first; the created key itself never appears', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/v1/api-keys',
        headers: bearer(t.keys.admin),
        payload: { name: 'ci-bot', role: 'ingest' },
      });
      expect(created.statusCode).toBe(201);
      const newKey = created.json<{ id: string; key: string }>();

      const res = await get('/v1/audit-log', t.keys.admin);
      expect(res.statusCode).toBe(200);
      const [newest] = res.json<AuditPage>().data;
      expect(newest).toMatchObject({
        actor_key_id: t.keyIds.admin,
        actor_role: 'admin',
        action: 'api_key.create',
        target_type: 'api_key',
        target_id: newKey.id,
      });
      expect(res.body).not.toContain(newKey.key);
    });

    it('pages with a cursor: no overlap, strictly older; a forged cursor is a 400', async () => {
      const first = (await get('/v1/audit-log?limit=2', t.keys.admin)).json<AuditPage>();
      expect(first.data).toHaveLength(2);
      expect(first.next_cursor).not.toBeNull();

      const second = (
        await get(`/v1/audit-log?limit=2&cursor=${first.next_cursor ?? ''}`, t.keys.admin)
      ).json<AuditPage>();
      expect(second.data.length).toBeGreaterThan(0);
      const lastOfFirst = BigInt(first.data.at(-1)?.id ?? '0');
      for (const row of second.data) expect(BigInt(row.id) < lastOfFirst).toBe(true);

      const forged = await get('/v1/audit-log?cursor=bm90LWEtY3Vyc29y', t.keys.admin);
      expect(forged.statusCode).toBe(400);
      expect(forged.json()).toMatchObject({ error: { code: 'invalid_cursor' } });
    });

    it('admin only, and only the caller tenant', async () => {
      for (const role of ['operator', 'viewer', 'ingest'] as const) {
        expect((await get('/v1/audit-log', t.keys[role])).statusCode).toBe(403);
      }
      const theirs = (await get('/v1/audit-log?limit=100', other.keys.admin)).json<AuditPage>();
      expect(theirs.data.length).toBeGreaterThan(0);
      const ourKeyIds = Object.values(t.keyIds);
      for (const row of theirs.data) {
        expect(ourKeyIds).not.toContain(row.target_id);
        expect(ourKeyIds).not.toContain(row.actor_key_id);
      }
    });
  });
});
