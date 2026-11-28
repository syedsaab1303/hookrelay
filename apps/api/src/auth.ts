import {
  asTenantId,
  can,
  hashApiKey,
  hashesEqual,
  isWellFormedApiKey,
  parseBearerToken,
  query,
  TenantScope,
  type Capability,
  type Pool,
  type Role,
  type TenantId,
} from '@hookrelay/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { forbidden, unauthorized } from './errors';
import type { Actor } from './services/audit';

/** Who is calling. Built only from the API key row, never from anything the caller sends. */
export interface AuthContext {
  keyId: string;
  keyName: string;
  keyPrefix: string;
  role: Role;
  tenantId: TenantId;
  tenantName: string;
  /** All tenant data access for this request goes through this scope. */
  tenant: TenantScope;
}

/** What a route requires: a capability from the RBAC table, or 'any' valid key. */
export type RouteAuth = Capability | 'any';

declare module 'fastify' {
  interface FastifyContextConfig {
    auth?: RouteAuth;
  }
  interface FastifyRequest {
    authContext: AuthContext | null;
  }
}

/**
 * Installs authentication and authorisation:
 * - every /v1 route must declare `config: { auth }`, or the app refuses to start (hard to forget);
 * - for those routes, an onRequest hook checks the Bearer key, then the role's capability.
 */
export function installAuth(app: FastifyInstance, deps: { pool: Pool }): void {
  app.decorateRequest('authContext', null);

  app.addHook('onRoute', (route) => {
    if (route.url.startsWith('/v1/') && route.config?.auth === undefined) {
      throw new Error(`${route.method.toString()} ${route.url} must declare config.auth`);
    }
  });

  app.addHook('onRequest', async (request, reply) => {
    const required = request.routeOptions.config.auth;
    if (required === undefined) return; // public route (health checks)

    try {
      request.authContext = await authenticate(deps.pool, request.headers.authorization);
    } catch (err) {
      void reply.header('www-authenticate', 'Bearer');
      throw err;
    }
    if (required !== 'any' && !can(request.authContext.role, required)) {
      throw forbidden();
    }
  });
}

interface KeyRow {
  id: string;
  tenant_id: string;
  name: string;
  role: Role;
  key_prefix: string;
  key_hash: Buffer;
  revoked_at: Date | null;
  tenant_name: string;
}

/**
 * Looks the key up by its SHA-256 hash (indexed, UNIQUE). No caching: a revoked key must fail on
 * the very next request. This lookup is the one query that is not tenant-scoped, because the
 * tenant is exactly what we are finding out.
 */
async function authenticate(pool: Pool, header: string | undefined): Promise<AuthContext> {
  const token = parseBearerToken(header);
  if (token === null || !isWellFormedApiKey(token)) throw unauthorized();

  const hash = hashApiKey(token);
  const [row] = await query<KeyRow>(
    pool,
    `SELECT k.id, k.tenant_id, k.name, k.role, k.key_prefix, k.key_hash, k.revoked_at,
            t.name AS tenant_name
       FROM api_keys k
       JOIN tenants t ON t.id = k.tenant_id
      WHERE k.key_hash = $1`,
    [hash],
  );
  // The index lookup already matched; the constant-time compare is defence in depth.
  if (!row || row.revoked_at !== null || !hashesEqual(row.key_hash, hash)) throw unauthorized();

  touchLastUsed(pool, row.id);

  const tenantId = asTenantId(row.tenant_id);
  return {
    keyId: row.id,
    keyName: row.name,
    keyPrefix: row.key_prefix,
    role: row.role,
    tenantId,
    tenantName: row.tenant_name,
    tenant: new TenantScope(tenantId, pool),
  };
}

/**
 * Records last use, at most once a minute per key, without delaying the request.
 * A failure here must never fail the request, so it is caught and ignored.
 */
function touchLastUsed(pool: Pool, keyId: string): void {
  query(
    pool,
    `UPDATE api_keys SET last_used_at = now()
      WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [keyId],
  ).catch(() => {});
}

/** For handlers on authenticated routes. Throws if used on a route that has no `config.auth`. */
export function getAuth(request: FastifyRequest): AuthContext {
  if (request.authContext === null) {
    throw new Error('getAuth() called on a route without config.auth');
  }
  return request.authContext;
}

/** The audit-log actor for a request: which key, with which role. */
export function actorOf(auth: AuthContext): Actor {
  return { keyId: auth.keyId, role: auth.role };
}
