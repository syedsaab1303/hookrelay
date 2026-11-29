import { randomBytes } from 'node:crypto';
import {
  createLogger,
  createPool,
  createRedis,
  ROLES,
  TenantScope,
  type Logger,
  type Pool,
  type Redis,
  type Resolver,
  type Role,
  type TenantId,
} from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import { buildApp, type AppDeps } from '../src/app';
import { createApiKey } from '../src/services/api-keys';
import { SYSTEM_ACTOR } from '../src/services/audit';
import { createTenant } from '../src/services/tenants';

export const silentLogger = (): Logger => createLogger({ service: 'api-test', level: 'silent' });

/** Encryption key used by test apps, so tests can decrypt what the API stored. */
export const TEST_SECRET_KEY: Buffer = randomBytes(32);
/** Integration tests may register http://127.0.0.1 endpoints, like local development. */
export const TEST_DEV_ALLOW_HOSTS = ['127.0.0.1'];

/**
 * Fake DNS for the SSRF check at registration, so tests never depend on real DNS:
 * hosts listed here resolve to private addresses; every other host resolves to a public one.
 */
export const TEST_PRIVATE_HOSTS: Record<string, string> = {
  'internal.example': '10.0.0.7',
  'metadata.example': '169.254.169.254',
  'loopback.example': '127.0.0.1',
};
export const testResolver: Resolver = async (hostname) => {
  if (hostname === 'unresolvable.example') {
    throw Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
  }
  return [{ address: TEST_PRIVATE_HOSTS[hostname] ?? '93.184.216.34', family: 4 }];
};

/** A Redis client that points nowhere and never connects unless used (unit tests). */
const unusedRedis = (): Redis =>
  createRedis('redis://127.0.0.1:1', { onError: () => {}, lazyConnect: true });

/**
 * A pool that points nowhere. pg connects lazily, so unit tests that never query are fine;
 * a test that accidentally queries fails loudly instead of touching a real database.
 */
export const unreachablePool = (): Pool =>
  createPool('postgres://nobody@127.0.0.1:1/nothing', {
    applicationName: 'unit-test',
    onError: () => {},
  });

export function buildUnitApp(overrides: Partial<AppDeps> = {}): FastifyInstance {
  return buildApp({
    logger: silentLogger(),
    pool: unreachablePool(),
    redis: unusedRedis(),
    endpointSecurity: {
      secretKey: TEST_SECRET_KEY,
      devAllowHosts: TEST_DEV_ALLOW_HOSTS,
      resolve: testResolver,
    },
    readinessChecks: [],
    readinessTimeoutMs: 50,
    ...overrides,
  });
}

// ---------- integration helpers (need DATABASE_URL and migrated schema) ----------

export function integrationPool(): Pool {
  const url = process.env['DATABASE_URL'];
  if (!url) throw new Error('DATABASE_URL must be set for integration tests');
  return createPool(url, { applicationName: 'hookrelay-test', onError: () => {} });
}

/** Redis keys of integration tests live under their own prefix (never dev data). */
export const TEST_REDIS_PREFIX = `test-api-${process.pid}:`;

export function integrationRedis(): Redis {
  const url = process.env['REDIS_URL'];
  if (!url) throw new Error('REDIS_URL must be set for integration tests');
  return createRedis(url, { onError: () => {}, keyPrefix: TEST_REDIS_PREFIX });
}

export function buildIntegrationApp(
  pool: Pool,
  redis: Redis = integrationRedis(),
  extra: Partial<AppDeps> = {},
): FastifyInstance {
  const app = buildApp({
    logger: silentLogger(),
    pool,
    redis,
    endpointSecurity: {
      secretKey: TEST_SECRET_KEY,
      devAllowHosts: TEST_DEV_ALLOW_HOSTS,
      resolve: testResolver,
    },
    readinessChecks: [],
    readinessTimeoutMs: 2_000,
    ...extra,
  });
  app.addHook('onClose', async () => {
    await redis.quit().catch(() => {});
  });
  return app;
}

export interface TestTenant {
  id: TenantId;
  scope: TenantScope;
  /** One full API key per role. */
  keys: Record<Role, string>;
  keyIds: Record<Role, string>;
}

/** A fresh tenant per test file keeps tests independent without truncating tables. */
export async function createTestTenant(pool: Pool, label: string): Promise<TestTenant> {
  const tenant = await createTenant(pool, `test ${label} ${Date.now()}`);
  const scope = new TenantScope(tenant.id, pool);
  const keys = {} as Record<Role, string>;
  const keyIds = {} as Record<Role, string>;
  for (const role of ROLES) {
    const created = await createApiKey(scope, SYSTEM_ACTOR, { name: `${label}-${role}`, role });
    keys[role] = created.key;
    keyIds[role] = created.id;
  }
  return { id: tenant.id, scope, keys, keyIds };
}

export const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
