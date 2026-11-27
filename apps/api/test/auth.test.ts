import { describe, expect, it } from '@jest/globals';
import { fastify } from 'fastify';
import { installAuth } from '../src/auth';
import { buildUnitApp, unreachablePool } from './helpers';

describe('auth: routes must declare what they need', () => {
  it('refuses to register a /v1 route that has no config.auth (fails at startup)', () => {
    const app = fastify();
    installAuth(app, { pool: unreachablePool() });

    expect(() => app.get('/v1/oops', async () => ({}))).toThrow(
      'GET /v1/oops must declare config.auth',
    );
  });

  it('allows routes outside /v1 without auth (health checks)', async () => {
    const app = fastify();
    installAuth(app, { pool: unreachablePool() });
    app.get('/healthz', async () => ({ status: 'ok' }));

    await expect(app.ready()).resolves.toBeDefined();
    await app.close();
  });
});

describe('auth: rejected before touching the database', () => {
  // The pool points nowhere: if any of these reached a query, the test would fail with a connection error.
  it.each([
    ['no header', undefined],
    ['wrong scheme', 'Basic dXNlcjpwYXNz'],
    ['not our key format', 'Bearer sk_live_abc'],
    ['truncated key', 'Bearer hr_live_abc'],
  ])('%s -> 401 with WWW-Authenticate', async (_label, authorization) => {
    const app = buildUnitApp();
    const res = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: authorization === undefined ? {} : { authorization },
    });

    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(res.json()).toMatchObject({ error: { code: 'unauthorized' } });
    await app.close();
  });
});
