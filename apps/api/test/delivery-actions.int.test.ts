import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  breakerKey,
  decryptSecret,
  endpointSecretContext,
  query,
  TOPICS,
  type Pool,
  type Redis,
} from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import {
  bearer,
  buildIntegrationApp,
  createTestTenant,
  integrationPool,
  integrationRedis,
  TEST_SECRET_KEY,
  type TestTenant,
} from './helpers';

/**
 * M3/M4 API: SSRF at registration, deliveries + replay, pause/resume, secret rotation, test event,
 * endpoint health. Real PostgreSQL and Redis (private key prefix); DNS is the fake test resolver.
 */
describe('delivery and endpoint actions', () => {
  let pool: Pool;
  let redis: Redis;
  let app: FastifyInstance;
  let t: TestTenant;
  let other: TestTenant;

  beforeAll(async () => {
    pool = integrationPool();
    redis = integrationRedis();
    app = buildIntegrationApp(pool, integrationRedis());
    t = await createTestTenant(pool, 'actions');
    other = await createTestTenant(pool, 'actions-other');
  });

  afterAll(async () => {
    await app.close();
    await redis.quit();
    await pool.end();
  });

  const call = (method: 'GET' | 'POST' | 'PATCH', url: string, key: string, payload?: object) =>
    app.inject({ method, url, headers: bearer(key), ...(payload ? { payload } : {}) });

  async function newEndpoint(tenant: TestTenant, url = 'https://hooks.customer.example/in') {
    const res = await call('POST', '/v1/endpoints', tenant.keys.operator, { url });
    expect(res.statusCode).toBe(201);
    return res.json<{ id: string; signing_secret: string }>();
  }

  async function newEvent(tenant: TestTenant) {
    const res = await call('POST', '/v1/events', tenant.keys.ingest, {
      type: 'order.created',
      payload: { n: 1 },
    });
    expect(res.statusCode).toBe(202);
    return res.json<{ event_id: string }>().event_id;
  }

  async function deliveryOf(eventId: string, endpointId: string) {
    const [row] = await query<{ id: string; status: string; round: number }>(
      pool,
      `SELECT id, status, round FROM deliveries WHERE event_id = $1 AND endpoint_id = $2`,
      [eventId, endpointId],
    );
    if (!row) throw new Error('delivery not found');
    return row;
  }

  const outboxReasons = async (deliveryId: string) =>
    (
      await query<{ reason: string; round: number }>(
        pool,
        `SELECT payload->>'reason' AS reason, (payload->>'round')::int AS round
           FROM outbox WHERE topic = $1 AND payload->>'delivery_id' = $2 ORDER BY id`,
        [TOPICS.deliveries, deliveryId],
      )
    ).map((r) => `${r.reason}:${r.round}`);

  describe('SSRF guard at registration', () => {
    it.each([
      ['https://169.254.169.254/latest/meta-data/', 'link-local'],
      ['https://10.1.2.3/', 'private'],
      ['https://[::1]/', 'loopback'],
      ['https://[::ffff:127.0.0.1]/', 'IPv4-mapped'],
      ['https://2852039166/', 'link-local'], // 169.254.169.254 written as one decimal number
      ['https://internal.example/hook', '10.0.0.7'],
      ['https://metadata.example/hook', '169.254.169.254'],
      ['https://unresolvable.example/hook', 'could not be resolved'],
    ])('rejects %s with 400 invalid_url', async (url, reason) => {
      const res = await call('POST', '/v1/endpoints', t.keys.operator, { url });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: 'invalid_url' } });
      expect(res.json<{ error: { message: string } }>().error.message).toContain(reason);
    });

    it('also on PATCH: an endpoint cannot be moved to a private address later', async () => {
      const endpoint = await newEndpoint(t);
      const res = await call('PATCH', `/v1/endpoints/${endpoint.id}`, t.keys.operator, {
        url: 'https://loopback.example/x',
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('deliveries: list, detail, replay', () => {
    it('lists and shows a delivery with its attempts; viewers can read, ingest keys cannot', async () => {
      const endpoint = await newEndpoint(t);
      const eventId = await newEvent(t);
      const delivery = await deliveryOf(eventId, endpoint.id);
      await query(
        pool,
        `INSERT INTO delivery_attempts (delivery_id, tenant_id, attempt_no, round, outcome, status_code, response_snippet)
         VALUES ($1, $2, 1, 1, 'http_error', 500, 'boom'), ($1, $2, 2, 1, 'success', 200, NULL)`,
        [delivery.id, t.id],
      );

      const list = await call('GET', `/v1/deliveries?event_id=${eventId}`, t.keys.viewer);
      expect(list.statusCode).toBe(200);
      expect(list.json<{ data: { id: string }[] }>().data.map((d) => d.id)).toContain(delivery.id);

      const detail = await call('GET', `/v1/deliveries/${delivery.id}`, t.keys.viewer);
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject({
        id: delivery.id,
        event_id: eventId,
        endpoint_id: endpoint.id,
        attempts: [
          { attempt_no: 1, outcome: 'http_error', status_code: 500, response_snippet: 'boom' },
          { attempt_no: 2, outcome: 'success', status_code: 200 },
        ],
      });

      expect((await call('GET', '/v1/deliveries', t.keys.ingest)).statusCode).toBe(403);
      expect(
        (await call('GET', `/v1/deliveries/${delivery.id}`, other.keys.viewer)).statusCode,
      ).toBe(404);
    });

    it('?status=dead is the dead-letter list', async () => {
      const endpoint = await newEndpoint(t);
      const eventId = await newEvent(t);
      const delivery = await deliveryOf(eventId, endpoint.id);
      await query(pool, `UPDATE deliveries SET status = 'dead', dead_at = now() WHERE id = $1`, [
        delivery.id,
      ]);

      const res = await call(
        'GET',
        `/v1/deliveries?status=dead&endpoint_id=${endpoint.id}`,
        t.keys.viewer,
      );
      expect(res.json<{ data: { id: string; status: string }[] }>().data).toEqual([
        expect.objectContaining({ id: delivery.id, status: 'dead' }),
      ]);
    });

    it('replay of a dead delivery starts round 2 (budget reset, history kept) and goes through the outbox', async () => {
      const endpoint = await newEndpoint(t);
      const eventId = await newEvent(t);
      const delivery = await deliveryOf(eventId, endpoint.id);
      await query(
        pool,
        `UPDATE deliveries SET status = 'dead', dead_at = now(), attempt_count = 8, round_attempts = 8 WHERE id = $1`,
        [delivery.id],
      );

      expect(
        (await call('POST', `/v1/deliveries/${delivery.id}/replay`, t.keys.viewer)).statusCode,
      ).toBe(403);
      expect(
        (await call('POST', `/v1/deliveries/${delivery.id}/replay`, other.keys.operator))
          .statusCode,
      ).toBe(404);

      const res = await call('POST', `/v1/deliveries/${delivery.id}/replay`, t.keys.operator);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        status: 'pending',
        round: 2,
        round_attempts: 0,
        attempt_count: 8,
        dead_at: null,
      });
      expect(await outboxReasons(delivery.id)).toEqual(['initial:1', 'replay:2']);

      const [audit] = await query<{ action: string; actor_role: string }>(
        pool,
        `SELECT action, actor_role FROM audit_log WHERE tenant_id = $1 AND target_id = $2`,
        [t.id, delivery.id],
      );
      expect(audit).toEqual({ action: 'delivery.replay', actor_role: 'operator' });

      const again = await call('POST', `/v1/deliveries/${delivery.id}/replay`, t.keys.operator);
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ error: { code: 'not_dead' } });
    });

    it('bulk replay of an endpoint respects max and is audited', async () => {
      const endpoint = await newEndpoint(t);
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1)
        ids.push((await deliveryOf(await newEvent(t), endpoint.id)).id);
      await query(
        pool,
        `UPDATE deliveries SET status = 'dead', dead_at = now() WHERE id = ANY ($1::uuid[])`,
        [ids],
      );

      expect(
        (await call('POST', `/v1/endpoints/${endpoint.id}/replay`, t.keys.viewer, { max: 2 }))
          .statusCode,
      ).toBe(403);
      expect(
        (await call('POST', `/v1/endpoints/${endpoint.id}/replay`, other.keys.operator, { max: 2 }))
          .statusCode,
      ).toBe(404);
      expect(
        (await call('POST', `/v1/endpoints/${endpoint.id}/replay`, t.keys.operator, { max: 5000 }))
          .statusCode,
      ).toBe(400);

      const first = await call('POST', `/v1/endpoints/${endpoint.id}/replay`, t.keys.operator, {
        max: 2,
      });
      expect(first.json()).toMatchObject({ replayed: 2 });
      const second = await call('POST', `/v1/endpoints/${endpoint.id}/replay`, t.keys.operator, {
        max: 2,
      });
      expect(second.json()).toMatchObject({ replayed: 1 });

      const audits = await query<{ details: { replayed: number } }>(
        pool,
        `SELECT details FROM audit_log WHERE tenant_id = $1 AND action = 'endpoint.replay_dead' AND target_id = $2 ORDER BY id`,
        [t.id, endpoint.id],
      );
      expect(audits.map((a) => a.details.replayed)).toEqual([2, 1]);
    });
  });

  describe('pause and resume', () => {
    it('pause parks new deliveries; resume releases them through the outbox (reason release)', async () => {
      const own = await createTestTenant(pool, 'pause');
      const endpoint = await newEndpoint(own);

      const paused = await call('POST', `/v1/endpoints/${endpoint.id}/pause`, own.keys.operator, {
        reason: 'maintenance',
      });
      expect(paused.statusCode).toBe(200);
      expect(paused.json()).toMatchObject({ status: 'paused', pause_reason: 'maintenance' });

      const delivery = await deliveryOf(await newEvent(own), endpoint.id);
      expect(delivery.status).toBe('parked');
      expect(await outboxReasons(delivery.id)).toEqual([]);

      const resumed = await call('POST', `/v1/endpoints/${endpoint.id}/resume`, own.keys.operator);
      expect(resumed.statusCode).toBe(200);
      expect(resumed.json()).toMatchObject({
        status: 'active',
        pause_reason: null,
        paused_at: null,
        released: 1,
      });
      const [after] = await query<{ status: string }>(
        pool,
        'SELECT status FROM deliveries WHERE id = $1',
        [delivery.id],
      );
      expect(after?.status).toBe('pending');
      expect(await outboxReasons(delivery.id)).toEqual(['release:1']);

      const actions = await query<{ action: string }>(
        pool,
        `SELECT action FROM audit_log WHERE tenant_id = $1 AND target_id = $2 ORDER BY id`,
        [own.id, endpoint.id],
      );
      expect(actions.map((a) => a.action)).toEqual([
        'endpoint.create',
        'endpoint.pause',
        'endpoint.resume',
      ]);
      expect(
        (await call('POST', `/v1/endpoints/${endpoint.id}/pause`, own.keys.viewer)).statusCode,
      ).toBe(403);
    });
  });

  describe('secret rotation', () => {
    it('admin only; the old secret keeps working during the overlap, the new one is returned once', async () => {
      const endpoint = await newEndpoint(t);
      expect(
        (await call('POST', `/v1/endpoints/${endpoint.id}/rotate-secret`, t.keys.operator))
          .statusCode,
      ).toBe(403);

      const before = Date.now();
      const res = await call('POST', `/v1/endpoints/${endpoint.id}/rotate-secret`, t.keys.admin, {
        overlap_seconds: 3600,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ signing_secret: string; previous_secret_expires_at: string }>();
      expect(body.signing_secret).toMatch(/^whsec_/);
      expect(body.signing_secret).not.toBe(endpoint.signing_secret);
      const expiresAt = Date.parse(body.previous_secret_expires_at);
      expect(expiresAt).toBeGreaterThan(before + 3_590_000);
      expect(expiresAt).toBeLessThan(Date.now() + 3_610_000);

      const secrets = await query<{ secret_enc: Buffer; expires_at: Date | null }>(
        pool,
        `SELECT secret_enc, expires_at FROM endpoint_secrets WHERE endpoint_id = $1 ORDER BY created_at`,
        [endpoint.id],
      );
      const plain = secrets.map((s) => ({
        secret: decryptSecret(s.secret_enc, TEST_SECRET_KEY, endpointSecretContext(endpoint.id)),
        expires: s.expires_at === null ? null : 'set',
      }));
      expect(plain).toEqual([
        { secret: endpoint.signing_secret, expires: 'set' },
        { secret: body.signing_secret, expires: null },
      ]);
    });

    it('overlap 0 retires the old secret at once', async () => {
      const endpoint = await newEndpoint(t);
      await call('POST', `/v1/endpoints/${endpoint.id}/rotate-secret`, t.keys.admin, {
        overlap_seconds: 0,
      });
      const [active] = await query<{ n: number }>(
        pool,
        `SELECT count(*)::int AS n FROM endpoint_secrets WHERE endpoint_id = $1 AND (expires_at IS NULL OR expires_at > now())`,
        [endpoint.id],
      );
      expect(active?.n).toBe(1);
    });

    it("another tenant's endpoint is 404", async () => {
      const endpoint = await newEndpoint(t);
      expect(
        (await call('POST', `/v1/endpoints/${endpoint.id}/rotate-secret`, other.keys.admin))
          .statusCode,
      ).toBe(404);
      // No body at all is fine too: the defaults apply (24 h overlap).
      const own = await call('POST', `/v1/endpoints/${endpoint.id}/rotate-secret`, t.keys.admin);
      expect(own.statusCode).toBe(200);
    });
  });

  describe('test event and health', () => {
    it('POST /test sends hookrelay.test to THIS endpoint only', async () => {
      const own = await createTestTenant(pool, 'test-event');
      const target = await newEndpoint(own);
      const bystander = await newEndpoint(own); // also subscribed to '*'

      const res = await call('POST', `/v1/endpoints/${target.id}/test`, own.keys.operator);
      expect(res.statusCode).toBe(202);
      const { event_id: eventId } = res.json<{ event_id: string }>();

      const rows = await query<{ endpoint_id: string; type: string }>(
        pool,
        `SELECT d.endpoint_id, e.type FROM deliveries d JOIN events e ON e.id = d.event_id WHERE d.event_id = $1`,
        [eventId],
      );
      expect(rows).toEqual([{ endpoint_id: target.id, type: 'hookrelay.test' }]);
      expect(rows.some((r) => r.endpoint_id === bystander.id)).toBe(false);
    });

    it('health shows breaker state, rate limit, last-hour success rate and delivery counts', async () => {
      const own = await createTestTenant(pool, 'health');
      const endpoint = await newEndpoint(own);
      const delivery = await deliveryOf(await newEvent(own), endpoint.id);
      await query(
        pool,
        `INSERT INTO delivery_attempts (delivery_id, tenant_id, attempt_no, round, outcome, status_code)
         VALUES ($1, $2, 1, 1, 'http_error', 503), ($1, $2, 2, 1, 'http_error', 503),
                ($1, $2, 3, 1, 'success', 200), ($1, $2, 4, 1, 'in_flight', NULL)`,
        [delivery.id, own.id],
      );

      const healthy = await call('GET', `/v1/endpoints/${endpoint.id}/health`, own.keys.viewer);
      expect(healthy.statusCode).toBe(200);
      expect(healthy.json()).toMatchObject({
        endpoint_id: endpoint.id,
        status: 'active',
        breaker: { state: 'closed', consecutive_failures: 0, open_until: null },
        rate_limit: { per_sec: 10, burst: 20 },
        last_hour: { attempts: 3, succeeded: 1, failed: 2 },
        deliveries: { pending: 1 },
      });
      expect(
        healthy.json<{ last_hour: { success_rate: number } }>().last_hour.success_rate,
      ).toBeCloseTo(1 / 3);

      const until = Date.now() + 60_000;
      await redis.hset(
        breakerKey(endpoint.id),
        'state',
        'open',
        'failures',
        '0',
        'open_until',
        String(until),
      );
      const open = await call('GET', `/v1/endpoints/${endpoint.id}/health`, own.keys.viewer);
      expect(open.json()).toMatchObject({
        breaker: { state: 'open', open_until: new Date(until).toISOString() },
      });

      const detail = await call('GET', `/v1/endpoints/${endpoint.id}`, own.keys.viewer);
      expect(detail.json()).toMatchObject({ breaker_state: 'open' });
      const list = await call('GET', '/v1/endpoints', own.keys.viewer);
      expect(list.json<{ data: { id: string; breaker_state: string }[] }>().data).toEqual([
        expect.objectContaining({ id: endpoint.id, breaker_state: 'open' }),
      ]);
      await redis.del(breakerKey(endpoint.id));
    });
  });
});
