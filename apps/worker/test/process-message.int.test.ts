import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { query, verify, type DeliveryMessage, type Pool } from '@hookrelay/core';
import type { Agent } from 'undici';
import { createDeliveryAgent } from '../src/http-client';
import { processDeliveryMessage, type ProcessDeps } from '../src/process-message';
import {
  attemptRows,
  createFixture,
  deliveryRow,
  integrationPool,
  TEST_SECRET_KEY,
  type Fixture,
  type FixtureOptions,
} from './fixtures';

/**
 * BUILD_SPEC 5.2 steps 2-8 against real PostgreSQL and a real HTTP receiver on 127.0.0.1 (Kafka is
 * not needed here: the consumer has its own test).
 */
interface Hit {
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}
type Handler = (req: IncomingMessage, res: ServerResponse, hit: Hit) => unknown;

describe('processDeliveryMessage (worker algorithm)', () => {
  let pool: Pool;
  let agent: Agent;
  let server: Server;
  let base: string;
  let handler: Handler = (_req, res) => res.end('ok');
  const hits: Hit[] = [];

  beforeAll(async () => {
    pool = integrationPool();
    agent = createDeliveryAgent({ connectTimeoutMs: 2_000 });
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const hit = {
          path: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        hits.push(hit);
        void handler(req, res, hit);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    hits.length = 0;
    handler = (_req, res) => res.end('ok');
  });

  afterAll(async () => {
    await agent.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  const deps = (overrides: Partial<ProcessDeps> = {}): ProcessDeps => ({
    pool,
    agent,
    workerId: 'worker-test',
    leaseMs: 60_000,
    secretKey: TEST_SECRET_KEY,
    maxResponseBytes: 16_384,
    ...overrides,
  });

  const fixture = (options: FixtureOptions = {}) =>
    createFixture(pool, { url: `${base}/hook`, ...options });

  const messageFor = (f: Fixture, overrides: Partial<DeliveryMessage> = {}): DeliveryMessage => ({
    delivery_id: f.deliveryId,
    tenant_id: f.tenantId,
    endpoint_id: f.endpointId,
    round: 1,
    reason: 'initial',
    ...overrides,
  });

  it('happy path: signs, POSTs, records a successful attempt and marks the delivery delivered', async () => {
    handler = (_req, res) => res.writeHead(200).end('{"received":true}');
    const f = await fixture();
    const now = Date.now();

    const result = await processDeliveryMessage(deps({ now: () => now }), messageFor(f));

    expect(result).toMatchObject({
      kind: 'attempted',
      attemptNo: 1,
      outcome: 'success',
      statusCode: 200,
      status: 'delivered',
      leaseLost: false,
    });

    // What the receiver got.
    expect(hits).toHaveLength(1);
    const hit = hits[0] as Hit;
    const seconds = String(Math.floor(now / 1000));
    expect(hit.headers).toMatchObject({
      'content-type': 'application/json',
      'user-agent': 'HookRelay/1.0',
      'webhook-id': `msg_${f.eventId}`,
      'webhook-timestamp': seconds,
      'x-hookrelay-delivery-id': f.deliveryId,
      'x-hookrelay-attempt': '1',
    });
    expect(JSON.parse(hit.body)).toEqual({
      type: 'order.created',
      timestamp: f.eventCreatedAt.toISOString(),
      data: { order_id: 'ord_42', amount: 49900, note: 'chai ☕' },
    });
    // The receiver can verify the signature over the exact bytes it received.
    expect(
      verify({
        secret: f.secrets[0] as string,
        msgId: hit.headers['webhook-id'] as string,
        timestamp: hit.headers['webhook-timestamp'] as string,
        signature: hit.headers['webhook-signature'] as string,
        body: hit.body,
        nowSeconds: Math.floor(now / 1000),
      }),
    ).toEqual({ ok: true });

    // What the database says.
    const row = await deliveryRow(pool, f.deliveryId);
    expect(row).toMatchObject({
      status: 'delivered',
      attempt_count: 1,
      last_status_code: 200,
      last_error: null,
      lease_owner: null,
      lease_expires_at: null,
    });
    expect(row.delivered_at).toBeInstanceOf(Date);
    const [attempt] = await attemptRows(pool, f.deliveryId);
    expect(attempt).toMatchObject({
      attempt_no: 1,
      outcome: 'success',
      status_code: 200,
      response_snippet: '{"received":true}',
    });
    expect(attempt?.finished_at).toBeInstanceOf(Date);
    expect(attempt?.latency_ms).toBeGreaterThanOrEqual(0);
  });

  it('a failed attempt is recorded and the delivery waits as retrying (schedule comes in M3)', async () => {
    handler = (_req, res) => res.writeHead(503).end('down for maintenance');
    const f = await fixture();

    const result = await processDeliveryMessage(deps(), messageFor(f));

    expect(result).toMatchObject({
      kind: 'attempted',
      outcome: 'http_error',
      statusCode: 503,
      status: 'retrying',
    });
    expect(await deliveryRow(pool, f.deliveryId)).toMatchObject({
      status: 'retrying',
      attempt_count: 1,
      last_status_code: 503,
      last_error: 'http_503',
      lease_owner: null,
    });
    expect((await attemptRows(pool, f.deliveryId))[0]).toMatchObject({
      outcome: 'http_error',
      status_code: 503,
      response_snippet: 'down for maintenance',
    });
  });

  it('an unreachable endpoint is a network_error attempt', async () => {
    const f = await createFixture(pool, { url: 'http://127.0.0.1:9/hook' }); // port 9: nothing listens
    const result = await processDeliveryMessage(deps(), messageFor(f));
    expect(result).toMatchObject({ kind: 'attempted', outcome: 'network_error', statusCode: null });
    expect((await deliveryRow(pool, f.deliveryId)).last_error).toMatch(/^network_error: /);
  });

  it('DUPLICATE message: the second copy is skipped, so there is one attempt and one HTTP call', async () => {
    const f = await fixture();
    const message = messageFor(f);

    expect(await processDeliveryMessage(deps(), message)).toMatchObject({ kind: 'attempted' });
    expect(await processDeliveryMessage(deps(), message)).toEqual({
      kind: 'skipped',
      reason: 'already_delivered',
    });

    expect(hits).toHaveLength(1);
    expect(await attemptRows(pool, f.deliveryId)).toHaveLength(1);
  });

  it('two copies at the same time (two workers): one attempt, one HTTP call', async () => {
    handler = (_req, res) => {
      setTimeout(() => res.end('ok'), 200);
    };
    const f = await fixture();
    const message = messageFor(f);

    const results = await Promise.all([
      processDeliveryMessage(deps({ workerId: 'worker-1' }), message),
      processDeliveryMessage(deps({ workerId: 'worker-2' }), message),
    ]);

    expect(results.map((r) => r.kind).sort()).toEqual(['attempted', 'skipped']);
    expect(hits).toHaveLength(1);
    expect(await attemptRows(pool, f.deliveryId)).toHaveLength(1);
  });

  it('another worker holds the lease: skipped without an HTTP call', async () => {
    const f = await fixture({ deliveryStatus: 'in_flight' });
    await query(
      pool,
      `UPDATE deliveries SET lease_owner = 'someone-else', lease_expires_at = now() + interval '1 minute' WHERE id = $1`,
      [f.deliveryId],
    );
    expect(await processDeliveryMessage(deps(), messageFor(f))).toMatchObject({
      kind: 'skipped',
      reason: 'not_claimable',
    });
    expect(hits).toHaveLength(0);
  });

  it('a message from an older round (the delivery was replayed since) is skipped', async () => {
    const f = await fixture();
    await query(pool, `UPDATE deliveries SET round = 2 WHERE id = $1`, [f.deliveryId]);
    expect(await processDeliveryMessage(deps(), messageFor(f, { round: 1 }))).toEqual({
      kind: 'skipped',
      reason: 'stale_round',
    });
    expect(hits).toHaveLength(0);
  });

  it.each([
    ['delivered', 'already_delivered'],
    ['dead', 'dead'],
  ] as const)('a %s delivery is skipped', async (status, reason) => {
    const f = await fixture({ deliveryStatus: status });
    expect(await processDeliveryMessage(deps(), messageFor(f))).toEqual({
      kind: 'skipped',
      reason,
    });
    expect(hits).toHaveLength(0);
  });

  it('a message whose tenant does not own the delivery finds nothing', async () => {
    const f = await fixture();
    const other = await fixture();
    expect(
      await processDeliveryMessage(deps(), messageFor(f, { tenant_id: other.tenantId })),
    ).toEqual({ kind: 'skipped', reason: 'not_found' });
    expect((await deliveryRow(pool, f.deliveryId)).status).toBe('pending');
    expect(hits).toHaveLength(0);
  });

  it('a paused endpoint parks the delivery: no attempt, no HTTP call', async () => {
    const f = await fixture({ endpointStatus: 'paused' });
    expect(await processDeliveryMessage(deps(), messageFor(f))).toEqual({ kind: 'parked' });
    expect((await deliveryRow(pool, f.deliveryId)).status).toBe('parked');
    expect(await attemptRows(pool, f.deliveryId)).toHaveLength(0);
    expect(hits).toHaveLength(0);
  });

  it('secret rotation overlap: one signature per active secret, each verifiable', async () => {
    const f = await fixture({ extraSecrets: 1 });
    const now = Date.now();
    await processDeliveryMessage(deps({ now: () => now }), messageFor(f));

    const hit = hits[0] as Hit;
    const signature = hit.headers['webhook-signature'] as string;
    expect(signature.split(' ')).toHaveLength(2);
    for (const secret of f.secrets) {
      expect(
        verify({
          secret,
          msgId: hit.headers['webhook-id'] as string,
          timestamp: hit.headers['webhook-timestamp'] as string,
          signature,
          body: hit.body,
          nowSeconds: Math.floor(now / 1000),
        }),
      ).toEqual({ ok: true });
    }
  });

  it('lease lost during the HTTP call: our attempt is recorded, the new owner is not overwritten', async () => {
    const f = await fixture();
    handler = async (_req, res) => {
      // While we wait for the receiver, our lease "expires" and worker-b takes the delivery.
      await query(
        pool,
        `UPDATE deliveries SET lease_owner = 'worker-b', lease_expires_at = now() + interval '1 minute' WHERE id = $1`,
        [f.deliveryId],
      );
      res.end('ok');
    };

    const result = await processDeliveryMessage(deps({ workerId: 'worker-a' }), messageFor(f));

    expect(result).toMatchObject({
      kind: 'attempted',
      outcome: 'success',
      leaseLost: true,
      status: null,
    });
    expect(await deliveryRow(pool, f.deliveryId)).toMatchObject({
      status: 'in_flight',
      lease_owner: 'worker-b',
    });
    expect((await attemptRows(pool, f.deliveryId))[0]).toMatchObject({ outcome: 'success' });
  });

  it('caps the HTTP timeout below the lease, so a healthy worker never outlives its lease', async () => {
    handler = (_req, res) => {
      setTimeout(() => res.end('too late'), 3_000);
    };
    const f = await fixture({ timeoutMs: 30_000 });
    const started = Date.now();

    const result = await processDeliveryMessage(deps({ leaseMs: 2_000 }), messageFor(f));

    expect(result).toMatchObject({ kind: 'attempted', outcome: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2_000);
  }, 10_000);

  it('a wrong SECRET_ENC_KEY throws before claiming, so no attempt is wasted', async () => {
    const f = await fixture();
    await expect(
      processDeliveryMessage(deps({ secretKey: Buffer.alloc(32, 1) }), messageFor(f)),
    ).rejects.toThrow();
    expect(await deliveryRow(pool, f.deliveryId)).toMatchObject({
      status: 'pending',
      attempt_count: 0,
    });
  });
});
