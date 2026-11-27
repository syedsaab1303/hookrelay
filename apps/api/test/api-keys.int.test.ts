import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { query, ROLES, type Pool } from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import {
  bearer,
  buildIntegrationApp,
  createTestTenant,
  integrationPool,
  type TestTenant,
} from './helpers';

interface KeyJson {
  id: string;
  name: string;
  role: string;
  prefix: string;
  key?: string;
  created_at: string;
  revoked_at: string | null;
}

describe('/v1/api-keys', () => {
  let pool: Pool;
  let app: FastifyInstance;
  let a: TestTenant;
  let b: TestTenant;

  beforeAll(async () => {
    pool = integrationPool();
    app = buildIntegrationApp(pool);
    a = await createTestTenant(pool, 'keys-a');
    b = await createTestTenant(pool, 'keys-b');
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  const create = (key: string, body: unknown) =>
    app.inject({
      method: 'POST',
      url: '/v1/api-keys',
      headers: bearer(key),
      payload: body as object,
    });

  describe('RBAC: admin only', () => {
    it.each(ROLES.filter((role) => role !== 'admin'))(
      '%s -> 403 on create, list and revoke',
      async (role) => {
        const key = a.keys[role];
        expect((await create(key, { name: 'x', role: 'viewer' })).statusCode).toBe(403);
        expect(
          (await app.inject({ method: 'GET', url: '/v1/api-keys', headers: bearer(key) }))
            .statusCode,
        ).toBe(403);
        expect(
          (
            await app.inject({
              method: 'DELETE',
              url: `/v1/api-keys/${a.keyIds.viewer}`,
              headers: bearer(key),
            })
          ).statusCode,
        ).toBe(403);
      },
    );
  });

  it('admin creates a key; the full key is returned once and works', async () => {
    const res = await create(a.keys.admin, { name: 'ci-ingest', role: 'ingest' });
    expect(res.statusCode).toBe(201);
    const body = res.json<KeyJson>();
    expect(body).toMatchObject({ name: 'ci-ingest', role: 'ingest', revoked_at: null });
    expect(body.key).toMatch(/^hr_live_/);
    expect(body.prefix).toBe(body.key?.slice(0, 16));
    expect(body).not.toHaveProperty('key_hash');

    const me = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(body.key ?? '') });
    expect(me.json()).toMatchObject({ role: 'ingest', tenant: { id: a.id } });
  });

  it('the list never contains a key or its hash', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/api-keys',
      headers: bearer(a.keys.admin),
    });
    expect(res.statusCode).toBe(200);
    for (const item of res.json<{ data: KeyJson[] }>().data) {
      expect(item).not.toHaveProperty('key');
      expect(item).not.toHaveProperty('key_hash');
    }
    for (const fullKey of Object.values(a.keys)) {
      expect(res.body).not.toContain(fullKey);
    }
  });

  it('paginates with a cursor without skipping or repeating keys', async () => {
    const own = await createTestTenant(pool, 'keys-page'); // 4 keys
    for (let i = 0; i < 3; i++)
      await create(own.keys.admin, { name: `extra-${i}`, role: 'viewer' });

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const url: string = `/v1/api-keys?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const res = await app.inject({ method: 'GET', url, headers: bearer(own.keys.admin) });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: KeyJson[]; next_cursor: string | null }>();
      expect(body.data.length).toBeLessThanOrEqual(2);
      seen.push(...body.data.map((k) => k.id));
      cursor = body.next_cursor;
    } while (cursor !== null);

    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });

  it('rejects an invalid cursor, bad body and bad id with 400', async () => {
    const badCursor = await app.inject({
      method: 'GET',
      url: '/v1/api-keys?cursor=garbage',
      headers: bearer(a.keys.admin),
    });
    expect(badCursor.json()).toMatchObject({ error: { code: 'invalid_cursor' } });

    const badRole = await create(a.keys.admin, { name: 'x', role: 'superuser' });
    expect(badRole.statusCode).toBe(400);
    expect(badRole.json()).toMatchObject({ error: { code: 'validation_error' } });

    const badId = await app.inject({
      method: 'DELETE',
      url: '/v1/api-keys/not-a-uuid',
      headers: bearer(a.keys.admin),
    });
    expect(badId.statusCode).toBe(400);
  });

  describe('tenant isolation', () => {
    it("lists only the caller's own keys", async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/api-keys',
        headers: bearer(a.keys.admin),
      });
      const ids = res.json<{ data: KeyJson[] }>().data.map((k) => k.id);
      for (const otherId of Object.values(b.keyIds)) expect(ids).not.toContain(otherId);
    });

    it("revoking another tenant's key -> 404, and that key keeps working", async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: `/v1/api-keys/${b.keyIds.viewer}`,
        headers: bearer(a.keys.admin),
      });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: { code: 'not_found' } });

      const me = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(b.keys.viewer) });
      expect(me.statusCode).toBe(200);
    });
  });

  it('revoking twice is idempotent and audited once', async () => {
    const own = await createTestTenant(pool, 'keys-audit');
    const revoke = () =>
      app.inject({
        method: 'DELETE',
        url: `/v1/api-keys/${own.keyIds.ingest}`,
        headers: bearer(own.keys.admin),
      });
    expect((await revoke()).statusCode).toBe(204);
    expect((await revoke()).statusCode).toBe(204);

    const rows = await query<{ action: string; actor_key_id: string; actor_role: string }>(
      pool,
      `SELECT action, actor_key_id, actor_role FROM audit_log
        WHERE tenant_id = $1 AND action = 'api_key.revoke'`,
      [own.id],
    );
    expect(rows).toEqual([
      { action: 'api_key.revoke', actor_key_id: own.keyIds.admin, actor_role: 'admin' },
    ]);
  });
});
