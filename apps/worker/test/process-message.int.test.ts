import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import {
  breakerKey,
  createRedis,
  exponentialMs,
  query,
  RETRY_SCHEDULE_KEY,
  TOPICS,
  verify,
  type BreakerConfig,
  type DeliveryMessage,
  type Pool,
  type Redis,
  type RetryPolicy,
} from '@hookrelay/core';
import type { Agent } from 'undici';
import { createDeliveryAgent } from '../src/http-client';
import { processDeliveryMessage, type ProcessDeps } from '../src/process-message';
import {
  attemptRows,
  createFixture,
  deliveryRow,
  extraDelivery,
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
  let redis: Redis;
  let agent: Agent;
  const redisPrefix = `test-worker-${Date.now()}:`;
  const policy: RetryPolicy = { baseMs: 1_000, capMs: 20_000, maxAttempts: 3 };
  const breakerConfig: BreakerConfig = {
    failureThreshold: 3,
    cooldownMs: 60_000,
    maxCooldownMs: 600_000,
    probeTimeoutMs: 60_000,
  };
  let server: Server;
  let base: string;
  let handler: Handler = (_req, res) => res.end('ok');
  const hits: Hit[] = [];

  beforeAll(async () => {
    pool = integrationPool();
    redis = createRedis(process.env['REDIS_URL'] ?? '', {
      onError: () => {},
      keyPrefix: redisPrefix,
    });
    agent = createDeliveryAgent({
      connectTimeoutMs: 2_000,
      ssrf: { devAllowHosts: ['127.0.0.1'] },
    });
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
    // keys() returns full names; del() adds the prefix itself, so strip it first.
    const keys = await redis.keys('*');
    if (keys.length > 0) await redis.del(...keys.map((k) => k.slice(redisPrefix.length)));
    await redis.quit();
    await pool.end();
  });

  const deps = (overrides: Partial<ProcessDeps> = {}): ProcessDeps => ({
    pool,
    redis,
    agent,
    workerId: 'worker-test',
    leaseMs: 60_000,
    secretKey: TEST_SECRET_KEY,
    maxResponseBytes: 16_384,
    retryPolicy: policy,
    breaker: breakerConfig,
    ssrf: { devAllowHosts: ['127.0.0.1'] },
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
    // End-to-end time for the metric, both timestamps on the PostgreSQL clock (no worker clock skew).
    const e2e = (result as { e2eSeconds: number | null }).e2eSeconds;
    expect(e2e).toBeCloseTo(
      ((row.delivered_at as Date).getTime() - f.eventCreatedAt.getTime()) / 1000,
      2,
    );
    expect(e2e).toBeGreaterThan(0);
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

  it('a failed attempt is recorded and the retry is scheduled after the backoff (DB + Redis ZSET)', async () => {
    handler = (_req, res) => res.writeHead(503).end('down for maintenance');
    const f = await fixture();
    const now = Date.now();

    const result = await processDeliveryMessage(deps({ now: () => now }), messageFor(f));

    expect(result).toMatchObject({
      kind: 'attempted',
      outcome: 'http_error',
      statusCode: 503,
      status: 'retrying',
      e2eSeconds: null,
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
    // Retry 1: equal jitter of 1 s -> due in [0.5 s, 1 s]; the same time in Postgres and in Redis.
    const due = (await deliveryRow(pool, f.deliveryId)).next_attempt_at?.getTime() ?? 0;
    expect(due - now).toBeGreaterThanOrEqual(exponentialMs(1, policy) / 2 - 1);
    expect(due - now).toBeLessThanOrEqual(exponentialMs(1, policy) + 1);
    expect(
      Math.abs(Number(await redis.zscore(RETRY_SCHEDULE_KEY, f.deliveryId)) - due),
    ).toBeLessThanOrEqual(1);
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

  it('a wrong SECRET_ENC_KEY is caught before claiming: deferred, so no attempt is wasted', async () => {
    const f = await fixture();
    expect(
      await processDeliveryMessage(deps({ secretKey: Buffer.alloc(32, 1) }), messageFor(f)),
    ).toMatchObject({ kind: 'deferred', reason: 'secret_unavailable' });
    expect(await deliveryRow(pool, f.deliveryId)).toMatchObject({
      status: 'retrying',
      attempt_count: 0,
    });
    expect(hits).toHaveLength(0);
  });

  describe('M3: retries and dead letters', () => {
    it('the last attempt of the round makes the delivery dead and writes the DLQ outbox row in the same transaction', async () => {
      handler = (_req, res) => res.writeHead(500).end('still broken');
      const f = await fixture();
      await query(
        pool,
        'UPDATE deliveries SET round_attempts = 2, attempt_count = 2 WHERE id = $1',
        [f.deliveryId],
      );

      const result = await processDeliveryMessage(deps(), messageFor(f));

      expect(result).toMatchObject({
        kind: 'attempted',
        attemptNo: 3,
        status: 'dead',
        nextAttemptAtMs: null,
      });
      const row = await deliveryRow(pool, f.deliveryId);
      expect(row).toMatchObject({ status: 'dead', next_attempt_at: null, last_error: 'http_500' });
      expect(row.dead_at).toBeInstanceOf(Date);
      const dlq = await query<{ payload: Record<string, unknown> }>(
        pool,
        "SELECT payload FROM outbox WHERE topic = $1 AND payload->>'delivery_id' = $2",
        [TOPICS.deliveriesDlq, f.deliveryId],
      );
      expect(dlq).toHaveLength(1);
      expect(dlq[0]?.payload).toMatchObject({
        delivery_id: f.deliveryId,
        attempt_count: 3,
        last_status_code: 500,
      });
      expect(await redis.zscore(RETRY_SCHEDULE_KEY, f.deliveryId)).toBeNull();
    });

    it('honours Retry-After on a 429: waits at least that long', async () => {
      handler = (_req, res) => res.writeHead(429, { 'retry-after': '7' }).end();
      const f = await fixture();
      const now = Date.now();
      await processDeliveryMessage(deps({ now: () => now }), messageFor(f));
      const due = (await deliveryRow(pool, f.deliveryId)).next_attempt_at?.getTime() ?? 0;
      expect(due - now).toBeGreaterThanOrEqual(7_000 - 1);
      expect(due - now).toBeLessThanOrEqual(7_000 + 1);
    });

    it('an early duplicate of a retry that is not due yet is skipped (not_due): the backoff is respected', async () => {
      const f = await fixture({ deliveryStatus: 'retrying' });
      await query(
        pool,
        "UPDATE deliveries SET next_attempt_at = now() + interval '1 minute' WHERE id = $1",
        [f.deliveryId],
      );
      expect(await processDeliveryMessage(deps(), messageFor(f, { reason: 'retry' }))).toEqual({
        kind: 'skipped',
        reason: 'not_due',
      });
      expect(hits).toHaveLength(0);
    });
  });

  describe('an endpoint without a usable signing secret (found in M5)', () => {
    // Before: the worker threw, the message was never committed and was redelivered every second,
    // so ONE bad endpoint blocked every delivery behind it on the same Kafka partition.
    it('a secret that cannot be decrypted (other key / tampered): deferred, no attempt, no request', async () => {
      const f = await fixture();
      await query(
        pool,
        `UPDATE endpoint_secrets SET secret_enc = set_byte(secret_enc, 20, (get_byte(secret_enc, 20) + 1) % 256)
          WHERE endpoint_id = $1`,
        [f.endpointId],
      );
      const before = Date.now();

      const result = await processDeliveryMessage(deps(), messageFor(f));

      expect(result).toMatchObject({ kind: 'deferred', reason: 'secret_unavailable' });
      if (result.kind === 'deferred') {
        expect(result.untilMs - before).toBeGreaterThanOrEqual(4 * 60_000); // checked again in ~5 min
      }
      expect(hits).toHaveLength(0);
      expect(await deliveryRow(pool, f.deliveryId)).toMatchObject({
        status: 'retrying',
        attempt_count: 0,
        defer_reason: 'secret_unavailable',
      });
      expect(await attemptRows(pool, f.deliveryId)).toHaveLength(0);
      expect(await redis.zscore(RETRY_SCHEDULE_KEY, f.deliveryId)).not.toBeNull();
    });

    it('no active secret at all: deferred the same way', async () => {
      const f = await fixture();
      await query(
        pool,
        `UPDATE endpoint_secrets SET expires_at = now() - interval '1 second' WHERE endpoint_id = $1`,
        [f.endpointId],
      );
      expect(await processDeliveryMessage(deps(), messageFor(f))).toMatchObject({
        kind: 'deferred',
        reason: 'secret_unavailable',
      });
      expect(hits).toHaveLength(0);
    });
  });

  describe('M4: breaker, rate limit, SSRF, fail-open', () => {
    it('breaker OPEN: the delivery is deferred without an attempt and without a request', async () => {
      const f = await fixture();
      const openUntil = Date.now() + 30_000;
      await redis.hset(breakerKey(f.endpointId), 'state', 'open', 'open_until', String(openUntil));

      const result = await processDeliveryMessage(deps(), messageFor(f));

      expect(result).toMatchObject({ kind: 'deferred', reason: 'breaker_open' });
      if (result.kind === 'deferred') {
        // Within the Redis/host clock difference plus the 500 ms jitter.
        expect(Math.abs(result.untilMs - openUntil)).toBeLessThanOrEqual(2_500);
      }
      expect(hits).toHaveLength(0);
      expect(await deliveryRow(pool, f.deliveryId)).toMatchObject({
        status: 'retrying',
        attempt_count: 0,
        round_attempts: 0,
        defer_reason: 'breaker_open', // the dashboard's "why delayed?" chip
      });
      expect(await attemptRows(pool, f.deliveryId)).toHaveLength(0);
      expect(await redis.zscore(RETRY_SCHEDULE_KEY, f.deliveryId)).not.toBeNull();
    });

    it('failed attempts open the breaker after the threshold (3 here)', async () => {
      handler = (_req, res) => res.writeHead(500).end();
      const first = await fixture();
      const all = [first, await extraDelivery(pool, first), await extraDelivery(pool, first)];
      for (const f of all) await processDeliveryMessage(deps(), messageFor(f));
      expect(await redis.hget(breakerKey(first.endpointId), 'state')).toBe('open');
      expect(hits).toHaveLength(3);

      // The next one is not even attempted.
      const fourth = await extraDelivery(pool, first);
      expect(await processDeliveryMessage(deps(), messageFor(fourth))).toMatchObject({
        kind: 'deferred',
        reason: 'breaker_open',
      });
      expect(hits).toHaveLength(3);
    });

    it('rate limit: with no token left the delivery is deferred and no attempt is used', async () => {
      const f = await fixture({ ratePerSec: 1, burst: 1 });
      const second = await extraDelivery(pool, f);

      expect(await processDeliveryMessage(deps(), messageFor(f))).toMatchObject({
        kind: 'attempted',
      });
      const result = await processDeliveryMessage(deps(), messageFor(second));

      expect(result).toMatchObject({ kind: 'deferred', reason: 'rate_limited' });
      if (result.kind === 'deferred')
        expect(result.untilMs - Date.now()).toBeLessThanOrEqual(1_200);
      expect(await deliveryRow(pool, second.deliveryId)).toMatchObject({
        status: 'retrying',
        attempt_count: 0,
        defer_reason: 'rate_limited',
      });
      expect(hits).toHaveLength(1);
    });

    it('two workers on ONE endpoint at the same time share the bucket: the receiver rate stays in the limit', async () => {
      const arrivals: number[] = [];
      handler = (_req, res) => {
        arrivals.push(Date.now());
        res.end('ok');
      };
      const f = await fixture({ ratePerSec: 10, burst: 2 });
      const all = [f];
      for (let i = 0; i < 19; i += 1) all.push(await extraDelivery(pool, f));

      // Each "worker" takes every other delivery; a deferred one is retried when it is due
      // (what the scheduler would do), so both keep competing for the same tokens.
      const work = async (workerId: string, list: Fixture[]) => {
        const queue = [...list];
        while (queue.length > 0) {
          const next = queue.shift() as Fixture;
          const result = await processDeliveryMessage(deps({ workerId }), messageFor(next));
          if (result.kind === 'deferred') {
            await new Promise((r) => setTimeout(r, Math.max(0, result.untilMs - Date.now())));
            queue.push(next);
          }
        }
      };
      await Promise.all([
        work(
          'worker-1',
          all.filter((_, i) => i % 2 === 0),
        ),
        work(
          'worker-2',
          all.filter((_, i) => i % 2 === 1),
        ),
      ]);

      expect(arrivals).toHaveLength(20);
      arrivals.sort((a, b) => a - b);
      const worst = Math.max(
        ...arrivals.map((start) => arrivals.filter((t) => t >= start && t < start + 1_000).length),
      );
      expect(worst).toBeLessThanOrEqual(2 + 10 + 1); // burst + rate per second (+1 clock granularity)
      expect((arrivals.at(-1) ?? 0) - (arrivals[0] ?? 0)).toBeGreaterThanOrEqual(1_500); // 18 tokens at 10/s
      for (const d of all) expect((await deliveryRow(pool, d.deliveryId)).attempt_count).toBe(1);
    }, 30_000);

    it.each([
      ['https://10.0.0.1/hook', 'private'],
      ['https://169.254.169.254/latest/meta-data/', 'metadata'],
      ['https://[::1]/hook', 'loopback'],
    ])('SSRF: %s is a failed attempt "ssrf_blocked" with no network call', async (url, reason) => {
      const f = await createFixture(pool, { url });
      const result = await processDeliveryMessage(deps(), messageFor(f));
      expect(result).toMatchObject({
        kind: 'attempted',
        outcome: 'ssrf_blocked',
        statusCode: null,
        status: 'retrying',
      });
      const [attempt] = await attemptRows(pool, f.deliveryId);
      expect(attempt).toMatchObject({ outcome: 'ssrf_blocked', error_class: 'ssrf_blocked' });
      expect(attempt?.response_snippet).toContain(reason);
      // An SSRF block says nothing about the receiver's health: the breaker is not touched.
      expect(await redis.exists(breakerKey(f.endpointId))).toBe(0);
    });

    it('a host that does not resolve is a network_error (ENOTFOUND), found before any connection', async () => {
      const f = await createFixture(pool, { url: 'https://does-not-exist.invalid/hook' });
      const noDns = async (): Promise<never> => {
        throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
      };
      const result = await processDeliveryMessage(
        deps({ ssrf: { devAllowHosts: [], resolve: noDns } }),
        messageFor(f),
      );
      expect(result).toMatchObject({ kind: 'attempted', outcome: 'network_error' });
      expect((await attemptRows(pool, f.deliveryId))[0]).toMatchObject({
        error_class: 'ENOTFOUND',
      });
    });

    it('Redis down: breaker and rate limit FAIL OPEN, the delivery still goes out (and it is reported)', async () => {
      const deadRedis = createRedis('redis://127.0.0.1:1', { onError: () => {} });
      const failedOpen: string[] = [];
      const f = await fixture();
      try {
        const result = await processDeliveryMessage(
          deps({ redis: deadRedis, onFailOpen: (component) => failedOpen.push(component) }),
          messageFor(f),
        );
        expect(result).toMatchObject({
          kind: 'attempted',
          outcome: 'success',
          status: 'delivered',
        });
      } finally {
        deadRedis.disconnect();
      }
      expect(failedOpen).toEqual(expect.arrayContaining(['breaker', 'rate_limiter']));
      expect(hits).toHaveLength(1);
    }, 30_000);
  });
});
