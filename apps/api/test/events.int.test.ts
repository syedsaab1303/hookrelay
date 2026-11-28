import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { deliveryMessageSchema, query, ROLES, TOPICS, type Pool } from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import { SYSTEM_ACTOR } from '../src/services/audit';
import { createEndpoint } from '../src/services/endpoints';
import {
  bearer,
  buildIntegrationApp,
  createTestTenant,
  integrationPool,
  TEST_DEV_ALLOW_HOSTS,
  TEST_SECRET_KEY,
  testResolver,
  type TestTenant,
} from './helpers';

interface IngestJson {
  event_id: string;
  deliveries: number;
}

describe('POST /v1/events (ingest + fan-out + outbox in one transaction)', () => {
  let pool: Pool;
  let app: FastifyInstance;
  /** Tenant with four endpoints that exercise the fan-out rules. */
  let t: TestTenant;
  const ep: Record<'all' | 'orders' | 'users' | 'paused', string> = {
    all: '',
    orders: '',
    users: '',
    paused: '',
  };

  async function addEndpoint(tenant: TestTenant, eventTypes: string[]): Promise<string> {
    const created = await createEndpoint(
      tenant.scope,
      SYSTEM_ACTOR,
      {
        url: 'https://example.com/hook',
        event_types: eventTypes,
        rate_limit_per_sec: 10,
        rate_limit_burst: 20,
        timeout_ms: 10_000,
      },
      { secretKey: TEST_SECRET_KEY, devAllowHosts: TEST_DEV_ALLOW_HOSTS, resolve: testResolver },
    );
    return created.id;
  }

  beforeAll(async () => {
    pool = integrationPool();
    app = buildIntegrationApp(pool);
    t = await createTestTenant(pool, 'events');
    ep.all = await addEndpoint(t, ['*']);
    ep.orders = await addEndpoint(t, ['order.created', 'order.paid']);
    ep.users = await addEndpoint(t, ['user.signup']);
    ep.paused = await addEndpoint(t, ['*']);
    await query(pool, `UPDATE endpoints SET status = 'paused' WHERE id = $1`, [ep.paused]);
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  const send = (key: string, body: object, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { ...bearer(key), ...headers },
      payload: body,
    });

  const count = async (sql: string, params: unknown[]) => {
    const [row] = await query<{ n: number }>(pool, sql, params);
    return row?.n ?? -1;
  };

  describe('RBAC', () => {
    it.each(ROLES)('%s', async (role) => {
      const res = await send(t.keys[role], { type: 'user.signup', payload: { id: role } });
      expect(res.statusCode).toBe(role === 'viewer' ? 403 : 202);
    });
  });

  it('fans out to matching endpoints: * and exact type; paused ones are parked', async () => {
    const res = await send(t.keys.ingest, { type: 'order.created', payload: { order_id: 42 } });
    expect(res.statusCode).toBe(202);
    const body = res.json<IngestJson>();
    expect(body.deliveries).toBe(3); // all + orders + paused (parked); not users

    const deliveries = await query<{ endpoint_id: string; status: string; round: number }>(
      pool,
      'SELECT endpoint_id, status, round FROM deliveries WHERE event_id = $1 ORDER BY status',
      [body.event_id],
    );
    expect(deliveries).toEqual(
      expect.arrayContaining([
        { endpoint_id: ep.all, status: 'pending', round: 1 },
        { endpoint_id: ep.orders, status: 'pending', round: 1 },
        { endpoint_id: ep.paused, status: 'parked', round: 1 },
      ]),
    );
    expect(deliveries).toHaveLength(3);
  });

  it('writes one outbox message per pending delivery, keyed by endpoint_id', async () => {
    const res = await send(t.keys.ingest, { type: 'order.paid', payload: { order_id: 7 } });
    const { event_id } = res.json<IngestJson>();

    const rows = await query<{
      topic: string;
      key: string;
      payload: unknown;
      published_at: Date | null;
    }>(
      pool,
      `SELECT o.topic, o.key, o.payload, o.published_at
         FROM outbox o JOIN deliveries d ON d.id = (o.payload->>'delivery_id')::uuid
        WHERE d.event_id = $1`,
      [event_id],
    );
    expect(rows).toHaveLength(2); // the parked delivery gets no message until the endpoint resumes
    for (const row of rows) {
      expect(row.topic).toBe(TOPICS.deliveries);
      expect(row.published_at).toBeNull(); // waiting for the relay (Part 1.4)
      const message = deliveryMessageSchema.parse(row.payload); // the exact Kafka message shape
      expect(message).toMatchObject({ tenant_id: t.id, round: 1, reason: 'initial' });
      expect(row.key).toBe(message.endpoint_id);
    }
  });

  it('accepts an event that matches no endpoint (stored, 0 deliveries)', async () => {
    const quiet = await createTestTenant(pool, 'events-quiet');
    await addEndpoint(quiet, ['user.signup']);

    const res = await send(quiet.keys.ingest, { type: 'invoice.voided', payload: {} });
    expect(res.statusCode).toBe(202);
    const { event_id, deliveries } = res.json<IngestJson>();
    expect(deliveries).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM events WHERE id = $1', [event_id])).toBe(1);
  });

  describe('idempotency', () => {
    const body = { type: 'order.created', payload: { order_id: 'idem-1', total: 100 } };

    it('same key + same body: 200 with the original event, nothing new written', async () => {
      const key = `idem-${Date.now()}-a`;
      const first = await send(t.keys.ingest, body, { 'idempotency-key': key });
      expect(first.statusCode).toBe(202);
      const original = first.json<IngestJson>();
      const outboxBefore = await count('SELECT count(*)::int AS n FROM outbox', []);

      const retry = await send(t.keys.ingest, body, { 'idempotency-key': key });
      expect(retry.statusCode).toBe(200);
      expect(retry.headers['idempotent-replay']).toBe('true');
      expect(retry.json()).toEqual(original);

      expect(
        await count(
          'SELECT count(*)::int AS n FROM events WHERE tenant_id = $1 AND idempotency_key = $2',
          [t.id, key],
        ),
      ).toBe(1);
      expect(await count('SELECT count(*)::int AS n FROM outbox', [])).toBe(outboxBefore);
    });

    it('same key + same body with different key order is still a replay', async () => {
      const key = `idem-${Date.now()}-b`;
      await send(t.keys.ingest, body, { 'idempotency-key': key });
      const reordered = { payload: { total: 100, order_id: 'idem-1' }, type: 'order.created' };
      const retry = await send(t.keys.ingest, reordered, { 'idempotency-key': key });
      expect(retry.statusCode).toBe(200);
    });

    it('same key + different body: 422 idempotency_key_reuse, nothing written', async () => {
      const key = `idem-${Date.now()}-c`;
      await send(t.keys.ingest, body, { 'idempotency-key': key });
      const eventsBefore = await count(
        'SELECT count(*)::int AS n FROM events WHERE tenant_id = $1',
        [t.id],
      );

      const res = await send(
        t.keys.ingest,
        { type: 'order.created', payload: { order_id: 'idem-1', total: 999 } },
        { 'idempotency-key': key },
      );
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ error: { code: 'idempotency_key_reuse' } });
      expect(
        await count('SELECT count(*)::int AS n FROM events WHERE tenant_id = $1', [t.id]),
      ).toBe(eventsBefore);
    });

    it('five parallel requests with the same key create exactly one event', async () => {
      const key = `idem-${Date.now()}-race`;
      const results = await Promise.all(
        Array.from({ length: 5 }, () => send(t.keys.ingest, body, { 'idempotency-key': key })),
      );
      const codes = results.map((r) => r.statusCode).sort();
      expect(codes).toEqual([200, 200, 200, 200, 202]);
      expect(new Set(results.map((r) => r.json<IngestJson>().event_id)).size).toBe(1);
      expect(
        await count(
          'SELECT count(*)::int AS n FROM events WHERE tenant_id = $1 AND idempotency_key = $2',
          [t.id, key],
        ),
      ).toBe(1);
    });

    it('keys are per tenant: another tenant may use the same key', async () => {
      const other = await createTestTenant(pool, 'events-other');
      const key = `idem-${Date.now()}-shared`;
      expect((await send(t.keys.ingest, body, { 'idempotency-key': key })).statusCode).toBe(202);
      expect((await send(other.keys.ingest, body, { 'idempotency-key': key })).statusCode).toBe(
        202,
      );
    });
  });

  describe('validation', () => {
    it.each([
      ['missing type', { payload: {} }],
      ['payload is not an object', { type: 'a.b', payload: [1, 2] }],
      ['type with a space', { type: 'order created', payload: {} }],
      ['unknown field', { type: 'a.b', payload: {}, tenant_id: 'x' }],
    ])('%s -> 400', async (_label, body) => {
      const res = await send(t.keys.ingest, body);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: 'validation_error' } });
    });

    it('rejects a bad Idempotency-Key header', async () => {
      const res = await send(
        t.keys.ingest,
        { type: 'a.b', payload: {} },
        { 'idempotency-key': 'x'.repeat(300) },
      );
      expect(res.statusCode).toBe(400);
    });

    it('rejects a body over 256 KB with 413', async () => {
      const res = await send(t.keys.ingest, {
        type: 'a.b',
        payload: { blob: 'x'.repeat(300_000) },
      });
      expect(res.statusCode).toBe(413);
      expect(res.json()).toMatchObject({ error: { code: 'payload_too_large' } });
    });
  });

  it('is atomic: if the outbox insert fails, the event and its deliveries are not saved', async () => {
    const victim = await createTestTenant(pool, 'events-atomic');
    await addEndpoint(victim, ['*']);
    // A test-only trigger that makes outbox inserts fail for this one tenant.
    await query(
      pool,
      `CREATE OR REPLACE FUNCTION hookrelay_test_fail_outbox() RETURNS trigger AS $$
       BEGIN
         IF NEW.payload->>'tenant_id' = '${victim.id}' THEN RAISE EXCEPTION 'simulated outbox failure'; END IF;
         RETURN NEW;
       END $$ LANGUAGE plpgsql`,
    );
    await query(
      pool,
      `CREATE TRIGGER hookrelay_test_fail_outbox BEFORE INSERT ON outbox
       FOR EACH ROW EXECUTE FUNCTION hookrelay_test_fail_outbox()`,
    );
    try {
      const res = await send(victim.keys.ingest, { type: 'order.created', payload: { n: 1 } });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({ error: { code: 'internal_error' } });

      expect(
        await count('SELECT count(*)::int AS n FROM events WHERE tenant_id = $1', [victim.id]),
      ).toBe(0);
      expect(
        await count('SELECT count(*)::int AS n FROM deliveries WHERE tenant_id = $1', [victim.id]),
      ).toBe(0);
    } finally {
      await query(pool, 'DROP TRIGGER IF EXISTS hookrelay_test_fail_outbox ON outbox');
      await query(pool, 'DROP FUNCTION IF EXISTS hookrelay_test_fail_outbox()');
    }
  });

  describe('GET /v1/events', () => {
    it('lists (viewer), filters by type and time, and hides payloads in the list', async () => {
      const own = await createTestTenant(pool, 'events-list');
      await send(own.keys.ingest, { type: 'order.created', payload: { secret_note: 'pii' } });
      await send(own.keys.ingest, { type: 'user.signup', payload: {} });

      const all = await app.inject({
        method: 'GET',
        url: '/v1/events',
        headers: bearer(own.keys.viewer),
      });
      expect(all.statusCode).toBe(200);
      expect(all.json<{ data: unknown[] }>().data).toHaveLength(2);
      expect(all.body).not.toContain('pii');

      const orders = await app.inject({
        method: 'GET',
        url: '/v1/events?type=order.created',
        headers: bearer(own.keys.viewer),
      });
      expect(orders.json<{ data: { type: string }[] }>().data.map((e) => e.type)).toEqual([
        'order.created',
      ]);

      const future = new Date(Date.now() + 60_000).toISOString();
      const none = await app.inject({
        method: 'GET',
        url: `/v1/events?from=${encodeURIComponent(future)}`,
        headers: bearer(own.keys.viewer),
      });
      expect(none.json<{ data: unknown[] }>().data).toHaveLength(0);

      const ingest = await app.inject({
        method: 'GET',
        url: '/v1/events',
        headers: bearer(own.keys.ingest),
      });
      expect(ingest.statusCode).toBe(403);
    });

    it('detail has the payload and one line per delivery; other tenants get 404', async () => {
      const res = await send(t.keys.ingest, {
        type: 'order.created',
        payload: { order_id: 'd-1' },
      });
      const { event_id } = res.json<IngestJson>();

      const detail = await app.inject({
        method: 'GET',
        url: `/v1/events/${event_id}`,
        headers: bearer(t.keys.viewer),
      });
      expect(detail.statusCode).toBe(200);
      const body = detail.json<{ payload: unknown; deliveries: { status: string }[] }>();
      expect(body.payload).toEqual({ order_id: 'd-1' });
      expect(body.deliveries.map((d) => d.status).sort()).toEqual(['parked', 'pending', 'pending']);

      const stranger = await createTestTenant(pool, 'events-stranger');
      const cross = await app.inject({
        method: 'GET',
        url: `/v1/events/${event_id}`,
        headers: bearer(stranger.keys.viewer),
      });
      expect(cross.statusCode).toBe(404);
    });
  });
});
