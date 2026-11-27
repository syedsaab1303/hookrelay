import type { Role, TenantScope } from '@hookrelay/core';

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
