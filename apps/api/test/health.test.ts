import { afterEach, describe, expect, it } from '@jest/globals';
import type { FastifyInstance } from 'fastify';
import { createLogger } from '@hookrelay/core';
import { buildApp } from '../src/app';
import type { ReadinessCheck } from '../src/readiness';

const ok = (name: string): ReadinessCheck => ({ name, check: async () => {} });
const failing = (name: string): ReadinessCheck => ({
  name,
  check: async () => {
    throw new Error('connect ECONNREFUSED 10.0.0.5:5432');
  },
});
const hanging = (name: string): ReadinessCheck => ({
  name,
  check: () => new Promise<void>(() => {}),
});

let app: FastifyInstance | undefined;

function makeApp(readinessChecks: ReadinessCheck[]): FastifyInstance {
  app = buildApp({
    logger: createLogger({ service: 'api-test', level: 'silent' }),
    readinessChecks,
    readinessTimeoutMs: 50,
  });
  return app;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('GET /healthz', () => {
  it('returns 200 without touching dependencies', async () => {
    const res = await makeApp([failing('postgres')]).inject({ method: 'GET', url: '/healthz' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });
});

describe('GET /readyz', () => {
  it('returns 200 when every dependency is ready', async () => {
    const res = await makeApp([ok('postgres'), ok('redis'), ok('kafka')]).inject({
      method: 'GET',
      url: '/readyz',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ok',
      checks: { postgres: 'ok', redis: 'ok', kafka: 'ok' },
    });
  });

  it('returns 503 when one dependency fails, without leaking error details', async () => {
    const res = await makeApp([ok('postgres'), failing('redis'), ok('kafka')]).inject({
      method: 'GET',
      url: '/readyz',
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      status: 'unavailable',
      checks: { postgres: 'ok', redis: 'fail', kafka: 'ok' },
    });
    expect(res.body).not.toContain('ECONNREFUSED');
    expect(res.body).not.toContain('10.0.0.5');
  });

  it('treats a hanging dependency as failed after the timeout', async () => {
    const res = await makeApp([ok('postgres'), hanging('kafka')]).inject({
      method: 'GET',
      url: '/readyz',
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ checks: { kafka: 'fail' } });
  });
});

describe('errors and request ids', () => {
  it('unknown routes return the standard error shape with a request id', async () => {
    const res = await makeApp([]).inject({ method: 'GET', url: '/nope' });
    const body = res.json<{ error: { code: string; message: string; request_id: string } }>();

    expect(res.statusCode).toBe(404);
    expect(body.error.code).toBe('not_found');
    expect(body.error.request_id).toBe(res.headers['x-request-id']);
  });

  it('echoes a safe incoming x-request-id', async () => {
    const res = await makeApp([]).inject({
      method: 'GET',
      url: '/healthz',
      headers: { 'x-request-id': 'abc-123' },
    });

    expect(res.headers['x-request-id']).toBe('abc-123');
  });

  it('replaces an unsafe incoming x-request-id with a generated one', async () => {
    const res = await makeApp([]).inject({
      method: 'GET',
      url: '/healthz',
      headers: { 'x-request-id': 'bad id with spaces <script>' },
    });

    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});
