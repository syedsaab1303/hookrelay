import { asTenantId, query, type Pool, type TenantId } from '@hookrelay/core';

/**
 * Tenants are created only by operators of HookRelay itself (the seed script), never through the
 * public API, so this is a system-level query without a TenantScope.
 */
export async function createTenant(
  pool: Pool,
  name: string,
): Promise<{ id: TenantId; name: string }> {
  const [row] = await query<{ id: string; name: string }>(
    pool,
    'INSERT INTO tenants (name) VALUES ($1) RETURNING id, name',
    [name],
  );
  if (!row) throw new Error('tenant insert returned no row');
  return { id: asTenantId(row.id), name: row.name };
}
