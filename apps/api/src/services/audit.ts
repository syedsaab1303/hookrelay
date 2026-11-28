import type { Role, TenantScope } from '@hookrelay/core';
import { badRequest } from '../errors';

/** Who did it. `null` key/role means the system itself (seed script, background jobs). */
export interface Actor {
  keyId: string | null;
  role: Role | null;
}

export const SYSTEM_ACTOR: Actor = { keyId: null, role: null };

export interface AuditEntry {
  /** Dotted verb, e.g. `api_key.create`, `endpoint.pause`, `delivery.replay`. */
  action: string;
  targetType: string;
  targetId: string;
  /** Never put secrets, keys or payload bodies here. */
  details?: Record<string, unknown>;
}

/** Appends to the audit log. Call it inside the same transaction as the change it records. */
export async function writeAudit(
  scope: TenantScope,
  actor: Actor,
  entry: AuditEntry,
): Promise<void> {
  await scope.query(
    `INSERT INTO audit_log (tenant_id, actor_key_id, actor_role, action, target_type, target_id, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      actor.keyId,
      actor.role,
      entry.action,
      entry.targetType,
      entry.targetId,
      entry.details ?? null,
    ],
  );
}

export interface AuditRow {
  id: string;
  actor_key_id: string | null;
  actor_role: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  details: Record<string, unknown> | null;
  created_at: Date;
}

/**
 * GET /v1/audit-log, newest first. The cursor is the last row's id (bigserial, so newer rows always
 * have larger ids); it is opaque to callers (base64url) and anything we did not issue is a 400.
 */
export async function listAuditLog(
  scope: TenantScope,
  options: { limit: number; cursor?: string | undefined },
): Promise<{ page: AuditRow[]; nextCursor: string | null }> {
  const before = options.cursor === undefined ? null : decodeAuditCursor(options.cursor);
  const rows = await scope.query<AuditRow>(
    `SELECT id::text AS id, actor_key_id, actor_role, action, target_type, target_id, details,
            created_at
       FROM audit_log
      WHERE tenant_id = $1 AND ($2::bigint IS NULL OR id < $2::bigint)
      ORDER BY id DESC
      LIMIT $3`,
    [before, options.limit + 1],
  );
  const page = rows.slice(0, options.limit);
  const last = page.at(-1);
  return {
    page,
    nextCursor:
      rows.length > options.limit && last ? Buffer.from(last.id).toString('base64url') : null,
  };
}

function decodeAuditCursor(raw: string): string {
  const id = Buffer.from(raw, 'base64url').toString('utf8');
  if (!/^[1-9][0-9]{0,18}$/.test(id)) throw badRequest('invalid_cursor', 'cursor is not valid');
  return id;
}
