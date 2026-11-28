import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createLogger, generateSigningSecret, sign } from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import { buildReceiver } from '../src/app';

/**
 * The receiver as the reference verifier (BUILD_SPEC 8.3, M2 DoD "tampered body fails verification").
 * Signs requests with sign() from packages/core, exactly as the worker does.
 */
describe('mock receiver: signature verification', () => {
  const NOW = 1_795_000_000;
  const secret = generateSigningSecret();
  let app: FastifyInstance;

  beforeEach(async () => {
    app = buildReceiver({
      logger: createLogger({ service: 'receiver-test', level: 'silent' }),
      now: () => NOW * 1000,
    });
    await app.inject({ method: 'PUT', url: '/control/hooks/alpha', payload: { secret } });
  });

  afterEach(async () => {
    await app.close();
  });

  /** A request exactly as HookRelay would send it. `tamper` changes it after signing. */
  function send(
    options: {
      body?: string;
      timestamp?: number;
      signWith?: string;
      tamper?: (req: { body: string; headers: Record<string, string> }) => void;
    } = {},
  ) {
    const body =
      options.body ??
      '{"type":"order.created","timestamp":"2026-11-28T10:00:00.000Z","data":{"amount":49900}}';
    const timestamp = options.timestamp ?? NOW;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'webhook-id': 'msg_evt_1',
      'webhook-timestamp': String(timestamp),
      'webhook-signature': sign({
        msgId: 'msg_evt_1',
        timestamp,
        body,
        secrets: [options.signWith ?? secret],
      }),
    };
    const req = { body, headers };
    options.tamper?.(req);
    return app.inject({
      method: 'POST',
      url: '/hook/alpha',
      headers: req.headers,
      payload: req.body,
    });
  }

  const lastRecord = async () => {
    const res = await app.inject({ method: 'GET', url: '/control/requests?name=alpha&limit=1' });
    return res.json<{ requests: Record<string, unknown>[] }>().requests[0];
  };

  it('accepts a correctly signed request', async () => {
    const res = await send();
    expect(res.statusCode).toBe(200);
    expect(await lastRecord()).toMatchObject({ verification: 'ok', response_status: 200 });
  });

  it('verifies the RAW body: unusual spacing and key order still verify', async () => {
    const res = await send({ body: '{ "data" : {"amount":49900} ,  "type":"order.created" }' });
    expect(res.statusCode).toBe(200);
  });

  it('rejects a TAMPERED body with 400 invalid signature', async () => {
    const res = await send({
      tamper: (req) => {
        req.body = req.body.replace('49900', '99900');
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid signature', reason: 'invalid_signature' });
    expect(await lastRecord()).toMatchObject({
      verification: 'invalid_signature',
      response_status: 400,
    });
  });

  it('rejects a signature made with another secret', async () => {
    const res = await send({ signWith: generateSigningSecret() });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a replayed request older than 5 minutes', async () => {
    const res = await send({ timestamp: NOW - 301 });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ reason: 'timestamp_too_old' });
  });

  it('rejects a request without signature headers', async () => {
    const res = await send({
      tamper: (req) => {
        delete req.headers['webhook-signature'];
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ reason: 'missing_headers' });
  });

  it('a rejected request is not "processed": a correct retry with the same id is accepted', async () => {
    await send({ signWith: generateSigningSecret() });
    const res = await send();
    expect(res.statusCode).toBe(200);
    expect(await lastRecord()).toMatchObject({
      verification: 'ok',
      seen_before: true,
      deduplicated: false,
    });
  });
});
