import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  decryptSecret,
  endpointSecretContext,
  query,
  ROLES,
  type Pool,
  type Role,
} from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import {
  bearer,
  buildIntegrationApp,
  createTestTenant,
  integrationPool,
  TEST_SECRET_KEY,
  type TestTenant,
} from './helpers';

interface EndpointJson {
  id: string;
  url: string;
  description: string | null;
  event_types: string[];
  status: string;
  rate_limit_per_sec: number;
  rate_limit_burst: number;
  timeout_ms: number;
  created_at: string;
  updated_at: string;
  signing_secret?: string;
}

describe('/v1/endpoints', () => {
  let pool: Pool;
  let app: FastifyInstance;
  let a: TestTenant;
  let b: TestTenant;

  beforeAll(async () => {
    pool = integrationPool();
    app = buildIntegrationApp(pool);
    a = await createTestTenant(pool, 'ep-a');
    b = await createTestTenant(pool, 'ep-b');
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  const create = (key: string, body: object) =>
    app.inject({ method: 'POST', url: '/v1/endpoints', headers: bearer(key), payload: body });
  const get = (key: string, url: string) =>
    app.inject({ method: 'GET', url, headers: bearer(key) });
  const patch = (key: string, id: string, body: object) =>
    app.inject({
      method: 'PATCH',
      url: `/v1/endpoints/${id}`,
      headers: bearer(key),
      payload: body,
    });

  async function createOk(tenant: TestTenant, body: object = {}): Promise<EndpointJson> {
    const res = await create(tenant.keys.operator, { url: 'https://example.com/hooks', ...body });
    expect(res.statusCode).toBe(201);
    return res.json<EndpointJson>();
  }

  describe('RBAC (BUILD_SPEC 6.3)', () => {
    const canManage: Record<Role, boolean> = {
      admin: true,
      operator: true,
      viewer: false,
      ingest: false,
    };
    const canRead: Record<Role, boolean> = {
      admin: true,
      operator: true,
      viewer: true,
      ingest: false,
    };

    it.each(ROLES)('%s: create, update and read follow the matrix', async (role) => {
      const existing = await createOk(a);

      const created = await create(a.keys[role], { url: 'https://example.com/rbac' });
      expect(created.statusCode).toBe(canManage[role] ? 201 : 403);

      const updated = await patch(a.keys[role], existing.id, { timeout_ms: 5000 });
      expect(updated.statusCode).toBe(canManage[role] ? 200 : 403);

      expect((await get(a.keys[role], '/v1/endpoints')).statusCode).toBe(canRead[role] ? 200 : 403);
      expect((await get(a.keys[role], `/v1/endpoints/${existing.id}`)).statusCode).toBe(
        canRead[role] ? 200 : 403,
      );
    });
  });

  it('creates an endpoint with defaults and returns the signing secret once', async () => {
    const body = await createOk(a, { url: 'https://EXAMPLE.com/Hooks' });

    expect(body).toMatchObject({
      url: 'https://example.com/Hooks', // host normalised
      description: null,
      event_types: ['*'],
      status: 'active',
      rate_limit_per_sec: 10,
      rate_limit_burst: 20,
      timeout_ms: 10000,
    });
    expect(body.signing_secret).toMatch(/^whsec_/);

    const fetched = await get(a.keys.viewer, `/v1/endpoints/${body.id}`);
    expect(fetched.statusCode).toBe(200);
    expect(fetched.body).not.toContain('whsec_');
    expect(fetched.json()).not.toHaveProperty('signing_secret');
  });

  it('stores the secret encrypted, bound to its endpoint id', async () => {
    const body = await createOk(a);
    const [row] = await query<{ secret_enc: Buffer; expires_at: Date | null }>(
      pool,
      'SELECT secret_enc, expires_at FROM endpoint_secrets WHERE endpoint_id = $1',
      [body.id],
    );
    if (!row) throw new Error('no secret row');

    expect(row.expires_at).toBeNull(); // the current secret
    expect(row.secret_enc.toString('utf8')).not.toContain('whsec_');
    expect(decryptSecret(row.secret_enc, TEST_SECRET_KEY, endpointSecretContext(body.id))).toBe(
      body.signing_secret,
    );
  });

  it.each([
    ['plain http to a public host', { url: 'http://example.com/x' }, 'invalid_url'],
    ['credentials in the URL', { url: 'https://u:p@example.com/x' }, 'invalid_url'],
    ['a non-standard port', { url: 'https://example.com:8443/x' }, 'invalid_url'],
    [
      'rate limit above 1000',
      { url: 'https://e.com', rate_limit_per_sec: 5000 },
      'validation_error',
    ],
    ['timeout below 1 s', { url: 'https://e.com', timeout_ms: 10 }, 'validation_error'],
    ['bad event type', { url: 'https://e.com', event_types: ['has space'] }, 'validation_error'],
    [
      'a sneaked-in tenant_id',
      { url: 'https://e.com', tenant_id: '00000000-0000-4000-8000-000000000001' },
      'validation_error',
    ],
  ])('rejects %s with 400', async (_label, body, code) => {
    const res = await create(a.keys.operator, body);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code } });
  });

  it('allows http to dev-allowlisted hosts (the mock receiver)', async () => {
    const res = await create(a.keys.operator, { url: 'http://127.0.0.1:4000/hook/alpha' });
    expect(res.statusCode).toBe(201);
  });

  describe('PATCH', () => {
    it('changes only the given fields and bumps updated_at', async () => {
      const before = await createOk(a, { description: 'orders', event_types: ['order.created'] });
      const res = await patch(a.keys.operator, before.id, { rate_limit_per_sec: 50 });

      expect(res.statusCode).toBe(200);
      const after = res.json<EndpointJson>();
      expect(after).toMatchObject({
        rate_limit_per_sec: 50,
        description: 'orders',
        event_types: ['order.created'],
        url: before.url,
      });
      expect(Date.parse(after.updated_at)).toBeGreaterThan(Date.parse(before.updated_at));
    });

    it('can clear the description with null', async () => {
      const before = await createOk(a, { description: 'temporary' });
      const res = await patch(a.keys.operator, before.id, { description: null });
      expect(res.json()).toMatchObject({ description: null });
    });

    it('validates a new URL the same way as create', async () => {
      const before = await createOk(a);
      const res = await patch(a.keys.operator, before.id, { url: 'http://example.com/x' });
      expect(res.json()).toMatchObject({ error: { code: 'invalid_url' } });
    });

    it('rejects an empty patch', async () => {
      const before = await createOk(a);
      expect((await patch(a.keys.operator, before.id, {})).statusCode).toBe(400);
    });

    it('audits the change with field names only', async () => {
      const before = await createOk(a);
      await patch(a.keys.admin, before.id, { timeout_ms: 7000 });
      const rows = await query<{ actor_role: string; details: { fields: string[] } }>(
        pool,
        `SELECT actor_role, details FROM audit_log
          WHERE tenant_id = $1 AND action = 'endpoint.update' AND target_id = $2`,
        [a.id, before.id],
      );
      expect(rows).toEqual([{ actor_role: 'admin', details: { fields: ['timeout_ms'] } }]);
    });
  });

  describe('tenant isolation', () => {
    it("another tenant's endpoint is 404 for get and patch, and stays unchanged", async () => {
      const theirs = await createOk(b, { timeout_ms: 15000 });

      expect((await get(a.keys.admin, `/v1/endpoints/${theirs.id}`)).statusCode).toBe(404);
      const res = await patch(a.keys.admin, theirs.id, { timeout_ms: 1000 });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: { code: 'not_found' } });

      const own = await get(b.keys.viewer, `/v1/endpoints/${theirs.id}`);
      expect(own.json()).toMatchObject({ timeout_ms: 15000 });
    });

    it("lists only the caller's endpoints", async () => {
      const theirs = await createOk(b);
      const res = await get(a.keys.viewer, '/v1/endpoints?limit=100');
      const ids = res.json<{ data: EndpointJson[] }>().data.map((e) => e.id);
      expect(ids).not.toContain(theirs.id);
      expect(ids.length).toBeGreaterThan(0);
    });
  });
});
