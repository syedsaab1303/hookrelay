import { randomBytes } from 'node:crypto';
import {
  createLogger,
  createPool,
  ROLES,
  TenantScope,
  type Logger,
  type Pool,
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
    endpointSecurity: { secretKey: TEST_SECRET_KEY, devAllowHosts: TEST_DEV_ALLOW_HOSTS },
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

export function buildIntegrationApp(pool: Pool): FastifyInstance {
  return buildApp({
    logger: silentLogger(),
    pool,
    endpointSecurity: { secretKey: TEST_SECRET_KEY, devAllowHosts: TEST_DEV_ALLOW_HOSTS },
    readinessChecks: [],
    readinessTimeoutMs: 2_000,
  });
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
