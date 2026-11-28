import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createLogger, generateSigningSecret } from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import { buildReceiver } from '../src/app';
import { MAX_RECORDED_REQUESTS } from '../src/store';

/**
 * Receiver behaviour without signatures (no secret configured for the hook, so verification is
 * 'no_secret'). Signature checks are in verification.test.ts.
 */
describe('mock receiver', () => {
  let app: FastifyInstance;
  let draw = 0.5;

  beforeEach(() => {
    draw = 0.5;
    app = buildReceiver({
      logger: createLogger({ service: 'receiver-test', level: 'silent' }),
      random: () => draw,
    });
  });

  afterEach(async () => {
    await app.close();
  });

  const hook = (
    name: string,
    webhookId = `msg_${Math.random()}`,
    body = '{"type":"order.created","data":{}}',
  ) =>
    app.inject({
      method: 'POST',
      url: `/hook/${name}`,
      headers: {
        'content-type': 'application/json',
        'webhook-id': webhookId,
        'x-hookrelay-attempt': '1',
      },
      payload: body,
    });

  const configure = (name: string, body: unknown) =>
    app.inject({ method: 'PUT', url: `/control/hooks/${name}`, payload: body as object });

  const requests = async (name?: string) => {
    const res = await app.inject({
      method: 'GET',
      url: `/control/requests${name ? `?name=${name}` : ''}`,
    });
    return res.json<{ requests: Record<string, unknown>[] }>().requests;
  };

  it('answers its health check', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('serves the HTML control page', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/html/);
    expect(res.body).toContain('HookRelay mock receiver');
  });

  it('a new hook answers 200 (mode ok) and records the request', async () => {
    const res = await hook('alpha', 'msg_1');
    expect(res.statusCode).toBe(200);
    const [record] = await requests('alpha');
    expect(record).toMatchObject({
      name: 'alpha',
      webhook_id: 'msg_1',
      attempt: '1',
      event_type: 'order.created',
      verification: 'no_secret',
      seen_before: false,
      deduplicated: false,
      mode: 'ok',
      response_status: 200,
    });
  });

  it('dedupes a webhook-id that was already processed: 200, flagged, not processed again', async () => {
    await configure('alpha', { mode: { type: 'fail_first_n', n: 0 } });
    expect((await hook('alpha', 'msg_same')).statusCode).toBe(200);

    const again = await hook('alpha', 'msg_same');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ ok: true, duplicate: true });
    const [latest] = await requests('alpha');
    expect(latest).toMatchObject({ seen_before: true, deduplicated: true });
  });

  it('a retry after a FAILED answer is not a duplicate: it is processed normally', async () => {
    await configure('beta', { mode: { type: 'fail_first_n', n: 1 } });
    expect((await hook('beta', 'msg_retry')).statusCode).toBe(500);

    const retry = await hook('beta', 'msg_retry');
    expect(retry.statusCode).toBe(200);
    const [latest] = await requests('beta');
    expect(latest).toMatchObject({ seen_before: true, deduplicated: false, response_status: 200 });
  });

  it.each([
    [{ type: 'fail_500' }, 500, {}],
    [{ type: 'status', code: 404 }, 404, {}],
    [{ type: 'rate_limit_429', retry_after: 7 }, 429, { 'retry-after': '7' }],
    [
      { type: 'redirect_302', to: 'http://10.0.0.1/internal' },
      302,
      { location: 'http://10.0.0.1/internal' },
    ],
    [{ type: 'bad_signature_reject' }, 400, {}],
    [{ type: 'injection_body' }, 500, {}],
  ])('mode %j answers %i', async (mode, status, headers) => {
    await configure('m', { mode });
    const res = await hook('m');
    expect(res.statusCode).toBe(status);
    expect(res.headers).toMatchObject(headers);
  });

  it('flaky uses the injected random source', async () => {
    await configure('f', { mode: { type: 'flaky', p: 0.5 } });
    draw = 0.1;
    expect((await hook('f')).statusCode).toBe(500);
    draw = 0.9;
    expect((await hook('f')).statusCode).toBe(200);
  });

  it('latency mode waits before answering', async () => {
    await configure('slow', { mode: { type: 'latency', ms: 150 } });
    const started = Date.now();
    expect((await hook('slow')).statusCode).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  });

  it('setting a mode resets the fail_first_n counter', async () => {
    await configure('c', { mode: { type: 'fail_first_n', n: 1 } });
    expect((await hook('c')).statusCode).toBe(500);
    expect((await hook('c')).statusCode).toBe(200);
    await configure('c', { mode: { type: 'fail_first_n', n: 1 } });
    expect((await hook('c')).statusCode).toBe(500);
  });

  describe('control API', () => {
    it('lists hooks without ever returning the secret', async () => {
      const secret = generateSigningSecret();
      await configure('alpha', { secret, mode: { type: 'fail_500' } });

      const res = await app.inject({ method: 'GET', url: '/control/hooks' });
      expect(res.json()).toEqual({
        hooks: [
          {
            name: 'alpha',
            mode: { type: 'fail_500' },
            has_secret: true,
            received: 0,
            processed: 0,
          },
        ],
      });
      expect(res.body).not.toContain(secret.slice(6));
    });

    it('can forget a secret with null', async () => {
      await configure('alpha', { secret: generateSigningSecret() });
      const res = await configure('alpha', { secret: null });
      expect(res.json()).toMatchObject({ has_secret: false });
    });

    it.each([[{ mode: { type: 'nope' } }], [{ secret: 'not-a-whsec' }], [{ unknown: true }]])(
      'rejects an invalid body %j with 400',
      async (body) => {
        expect((await configure('alpha', body)).statusCode).toBe(400);
      },
    );

    it('rejects an invalid hook name', async () => {
      expect((await configure('bad.name', { mode: { type: 'ok' } })).statusCode).toBe(400);
      expect((await hook('bad.name')).statusCode).toBe(404);
    });

    it(`keeps only the last ${MAX_RECORDED_REQUESTS} requests, newest first`, async () => {
      for (let i = 0; i < MAX_RECORDED_REQUESTS + 5; i += 1) await hook('many', `msg_${i}`);
      const all = await requests();
      expect(all).toHaveLength(MAX_RECORDED_REQUESTS);
      expect(all[0]).toMatchObject({ webhook_id: `msg_${MAX_RECORDED_REQUESTS + 4}` });
      expect(all.at(-1)).toMatchObject({ webhook_id: 'msg_5' });
    });

    it('DELETE /control forgets hooks and requests', async () => {
      await configure('alpha', { mode: { type: 'fail_500' } });
      await hook('alpha');
      expect((await app.inject({ method: 'DELETE', url: '/control' })).statusCode).toBe(204);
      expect(await requests()).toEqual([]);
      expect((await app.inject({ method: 'GET', url: '/control/hooks' })).json()).toEqual({
        hooks: [],
      });
    });
  });

  it('timeout mode never answers: the sender gives up', async () => {
    await configure('t', { mode: { type: 'timeout' } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    await expect(
      fetch(`http://127.0.0.1:${port}/hook/t`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'webhook-id': 'msg_t' },
        body: '{}',
        signal: AbortSignal.timeout(300),
      }),
    ).rejects.toThrow();

    // The receiver notices the sender left and records that it never answered.
    const deadline = Date.now() + 2_000;
    let record: Record<string, unknown> | undefined;
    while (Date.now() < deadline) {
      record = (await requests('t'))[0];
      if (record?.['sender_gone'] === true) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(record).toMatchObject({ mode: 'timeout', response_status: null, sender_gone: true });
  });
});
