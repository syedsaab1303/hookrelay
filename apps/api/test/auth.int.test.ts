import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { generateApiKey, query, type Pool } from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import {
  bearer,
  buildIntegrationApp,
  createTestTenant,
  integrationPool,
  type TestTenant,
} from './helpers';

describe('authentication against the database', () => {
  let pool: Pool;
  let app: FastifyInstance;
  let tenant: TestTenant;

  beforeAll(async () => {
    pool = integrationPool();
    app = buildIntegrationApp(pool);
    tenant = await createTestTenant(pool, 'auth');
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('GET /v1/me returns the tenant, role and key of the caller', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: bearer(tenant.keys.viewer),
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<{ tenant: { id: string; name: string } }>();
    expect(body.tenant.name).toContain('test auth');
    expect(body).toEqual({
      tenant: { id: tenant.id, name: body.tenant.name },
      role: 'viewer',
      key: {
        id: tenant.keyIds.viewer,
        name: 'auth-viewer',
        prefix: tenant.keys.viewer.slice(0, 16),
      },
      // The dashboard shows or hides buttons from this list; the server still checks every call.
      capabilities: ['data:read', 'agent:run'],
    });
  });

  it('every role, including ingest, may call /v1/me', async () => {
    for (const key of Object.values(tenant.keys)) {
      const res = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(key) });
      expect(res.statusCode).toBe(200);
    }
  });

  it('a well-formed key that does not exist -> 401', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: bearer(generateApiKey().key),
    });
    expect(res.statusCode).toBe(401);
  });

  it('records last_used_at', async () => {
    await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(tenant.keys.operator) });
    // The update is fire-and-forget; give it a moment.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const [row] = await query<{ last_used_at: Date | null }>(
      pool,
      'SELECT last_used_at FROM api_keys WHERE id = $1',
      [tenant.keyIds.operator],
    );
    expect(row?.last_used_at).toBeInstanceOf(Date);
  });

  it('a revoked key fails on the very next request', async () => {
    const own = await createTestTenant(pool, 'revoke');
    const before = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: bearer(own.keys.viewer),
    });
    expect(before.statusCode).toBe(200);

    const revoke = await app.inject({
      method: 'DELETE',
      url: `/v1/api-keys/${own.keyIds.viewer}`,
      headers: bearer(own.keys.admin),
    });
    expect(revoke.statusCode).toBe(204);

    const after = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: bearer(own.keys.viewer),
    });
    expect(after.statusCode).toBe(401);
  });
});
