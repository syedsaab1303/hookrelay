/**
 * Role-based access control (BUILD_SPEC 6.3).
 *
 * The roles are not a simple ladder: `ingest` can send events but cannot read anything, and
 * `viewer` can read but cannot send. So permissions are an explicit capability -> roles table,
 * not "role level >= N".
 */
export const ROLES = ['admin', 'operator', 'viewer', 'ingest'] as const;
export type Role = (typeof ROLES)[number];

export const CAPABILITIES = {
  /** POST /v1/events */
  'events:send': ['admin', 'operator', 'ingest'],
  /** Read events, deliveries, endpoints, stats */
  'data:read': ['admin', 'operator', 'viewer'],
  /** Create / update / pause / resume / test endpoints */
  'endpoints:manage': ['admin', 'operator'],
  /** Replay dead deliveries */
  'deliveries:replay': ['admin', 'operator'],
  /** Rotate an endpoint's signing secret */
  'secrets:rotate': ['admin'],
  /** Manage API keys, read the audit log */
  'admin:manage': ['admin'],
  /** Start a (read-only) agent investigation */
  'agent:run': ['admin', 'operator', 'viewer'],
  /** Approve or reject actions the agent proposed */
  'agent:approve': ['admin', 'operator'],
} as const satisfies Record<string, readonly Role[]>;

export type Capability = keyof typeof CAPABILITIES;

export function can(role: Role, capability: Capability): boolean {
  const allowed: readonly Role[] = CAPABILITIES[capability];
  return allowed.includes(role);
}

/**
 * Every capability the role has, in table order. GET /v1/me sends this list so the dashboard can hide
 * buttons the caller may not use. That is convenience only: the server still checks every request.
 */
export function capabilitiesOf(role: Role): Capability[] {
  return (Object.keys(CAPABILITIES) as Capability[]).filter((capability) => can(role, capability));
}

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}
