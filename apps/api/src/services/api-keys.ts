import { decodeCursor, generateApiKey, toPage, type Role, type TenantScope } from '@hookrelay/core';
import { badRequest } from '../errors';
import { writeAudit, type Actor } from './audit';

/** Row shape returned to routes. `key_hash` is deliberately never selected. */
export interface ApiKeyRow {
  id: string;
  name: string;
  role: Role;
  prefix: string;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
  cursor_created_at: string;
}

const COLUMNS = `id, name, role, key_prefix AS prefix, created_at, last_used_at, revoked_at,
                 created_at::text AS cursor_created_at`;

/** Creates a key and returns it once. Only the hash is stored. Audited in the same transaction. */
export async function createApiKey(
  scope: TenantScope,
  actor: Actor,
  input: { name: string; role: Role },
): Promise<ApiKeyRow & { key: string }> {
  const generated = generateApiKey();
  return scope.transaction(async (tx) => {
    const [row] = await tx.query<ApiKeyRow>(
      `INSERT INTO api_keys (tenant_id, name, role, key_prefix, key_hash)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING ${COLUMNS}`,
      [input.name, input.role, generated.prefix, generated.hash],
    );
    if (!row) throw new Error('api key insert returned no row');
    await writeAudit(tx, actor, {
      action: 'api_key.create',
      targetType: 'api_key',
      targetId: row.id,
      details: { name: row.name, role: row.role, prefix: row.prefix },
    });
    return { ...row, key: generated.key };
  });
}

/** Newest first, cursor-paginated. */
export async function listApiKeys(
  scope: TenantScope,
  options: { limit: number; cursor?: string | undefined },
): Promise<{ page: ApiKeyRow[]; nextCursor: string | null }> {
  const cursor = options.cursor === undefined ? null : decodeCursor(options.cursor);
  if (options.cursor !== undefined && cursor === null) {
    throw badRequest('invalid_cursor', 'cursor is not valid');
  }
  const rows = await scope.query<ApiKeyRow>(
    `SELECT ${COLUMNS}
       FROM api_keys
      WHERE tenant_id = $1
        AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
      ORDER BY created_at DESC, id DESC
      LIMIT $4`,
    [cursor?.createdAt ?? null, cursor?.id ?? null, options.limit + 1],
  );
  return toPage(rows, options.limit);
}

/**
 * Revokes a key of this tenant. Returns false if no such key exists in this tenant.
 * Revoking twice is fine: the original revoked_at is kept.
 */
export async function revokeApiKey(
  scope: TenantScope,
  actor: Actor,
  keyId: string,
): Promise<boolean> {
  return scope.transaction(async (tx) => {
    // FOR UPDATE locks the row, so two concurrent revokes cannot both write an audit entry.
    const [existing] = await tx.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM api_keys WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
      [keyId],
    );
    if (!existing) return false;
    if (existing.revoked_at === null) {
      await tx.query('UPDATE api_keys SET revoked_at = now() WHERE tenant_id = $1 AND id = $2', [
        keyId,
      ]);
      await writeAudit(tx, actor, {
        action: 'api_key.revoke',
        targetType: 'api_key',
        targetId: keyId,
      });
    }
    return true;
  });
}
