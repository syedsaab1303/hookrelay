import {
  breakerSnapshots,
  checkEndpointTarget,
  checkEndpointUrl,
  encryptSecret,
  endpointSecretContext,
  generateSigningSecret,
  toPage,
  type BreakerSnapshot,
  type CreateEndpointInput,
  type Redis,
  type Resolver,
  type TenantScope,
  type UpdateEndpointInput,
} from '@hookrelay/core';
import { badRequest, notFound } from '../errors';
import { writeAudit, type Actor } from './audit';
import { parseCursor } from './cursor';
import { enqueueForTenant } from './deliveries';

export interface EndpointSecurity {
  /** Key for encrypting signing secrets at rest (SECRET_ENC_KEY). */
  secretKey: Buffer;
  /** Hosts allowed to use http, any port and private addresses (development only). */
  devAllowHosts: readonly string[];
  /** DNS for the SSRF check. Tests inject a fake one; default is the system resolver. */
  resolve?: Resolver;
}

export interface EndpointRow {
  id: string;
  url: string;
  description: string | null;
  event_types: string[];
  status: 'active' | 'paused';
  rate_limit_per_sec: number;
  rate_limit_burst: number;
  timeout_ms: number;
  pause_reason: string | null;
  paused_at: Date | null;
  created_at: Date;
  updated_at: Date;
  cursor_created_at: string;
}

const COLUMNS = `id, url, description, event_types, status, rate_limit_per_sec, rate_limit_burst,
                 timeout_ms, pause_reason, paused_at, created_at, updated_at,
                 created_at::text AS cursor_created_at`;

/**
 * Validates the URL (static rules + SSRF: the host must resolve, and only to public addresses) and
 * returns its normalised form. The worker checks again before EVERY delivery, because DNS can change.
 */
async function normaliseUrl(raw: string, security: EndpointSecurity): Promise<string> {
  const result = checkEndpointUrl(raw, { devAllowHosts: security.devAllowHosts });
  if (!result.ok) throw badRequest('invalid_url', result.reason);
  const target = await checkEndpointTarget(raw, {
    devAllowHosts: security.devAllowHosts,
    ...(security.resolve ? { resolve: security.resolve } : {}),
  });
  if (!target.ok) throw badRequest('invalid_url', target.reason);
  return result.url.href;
}

/**
 * Creates an endpoint and its first signing secret in one transaction.
 * The plaintext secret is returned once; only its AES-256-GCM ciphertext is stored.
 */
export async function createEndpoint(
  scope: TenantScope,
  actor: Actor,
  input: CreateEndpointInput,
  security: EndpointSecurity,
): Promise<EndpointRow & { signing_secret: string }> {
  const url = await normaliseUrl(input.url, security);
  const signingSecret = generateSigningSecret();

  return scope.transaction(async (tx) => {
    const [endpoint] = await tx.query<EndpointRow>(
      `INSERT INTO endpoints
         (tenant_id, url, description, event_types, rate_limit_per_sec, rate_limit_burst, timeout_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${COLUMNS}`,
      [
        url,
        input.description ?? null,
        input.event_types,
        input.rate_limit_per_sec,
        input.rate_limit_burst,
        input.timeout_ms,
      ],
    );
    if (!endpoint) throw new Error('endpoint insert returned no row');

    // endpoint_secrets has no tenant_id column. Selecting the endpoint through the tenant filter
    // keeps this insert tenant-scoped: it can only attach a secret to this tenant's endpoint.
    const encrypted = encryptSecret(
      signingSecret,
      security.secretKey,
      endpointSecretContext(endpoint.id),
    );
    await tx.query(
      `INSERT INTO endpoint_secrets (endpoint_id, secret_enc)
       SELECT id, $3 FROM endpoints WHERE tenant_id = $1 AND id = $2`,
      [endpoint.id, encrypted],
    );

    await writeAudit(tx, actor, {
      action: 'endpoint.create',
      targetType: 'endpoint',
      targetId: endpoint.id,
      // The host only: a full URL can carry tokens in its path or query string.
      details: { host: new URL(endpoint.url).host, event_types: endpoint.event_types },
    });

    return { ...endpoint, signing_secret: signingSecret };
  });
}

export async function getEndpoint(scope: TenantScope, id: string): Promise<EndpointRow | null> {
  const [row] = await scope.query<EndpointRow>(
    `SELECT ${COLUMNS} FROM endpoints WHERE tenant_id = $1 AND id = $2`,
    [id],
  );
  return row ?? null;
}

export async function listEndpoints(
  scope: TenantScope,
  options: { limit: number; cursor?: string | undefined; status?: 'active' | 'paused' | undefined },
): Promise<{ page: EndpointRow[]; nextCursor: string | null }> {
  const cursor = parseCursor(options.cursor);
  const rows = await scope.query<EndpointRow>(
    `SELECT ${COLUMNS}
       FROM endpoints
      WHERE tenant_id = $1
        AND ($2::text IS NULL OR status = $2::text)
        AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
      ORDER BY created_at DESC, id DESC
      LIMIT $5`,
    [options.status ?? null, cursor?.createdAt ?? null, cursor?.id ?? null, options.limit + 1],
  );
  return toPage(rows, options.limit);
}

/** Columns a PATCH may change. Column names are fixed here; only values come from the request. */
const UPDATABLE_COLUMNS = [
  'url',
  'description',
  'event_types',
  'rate_limit_per_sec',
  'rate_limit_burst',
  'timeout_ms',
] as const satisfies readonly (keyof UpdateEndpointInput)[];

/** Updates only the fields present in `patch`. Returns null if the endpoint is not in this tenant. */
export async function updateEndpoint(
  scope: TenantScope,
  actor: Actor,
  id: string,
  patch: UpdateEndpointInput,
  security: EndpointSecurity,
): Promise<EndpointRow | null> {
  const values: Partial<Record<(typeof UPDATABLE_COLUMNS)[number], unknown>> = { ...patch };
  if (patch.url !== undefined) values.url = await normaliseUrl(patch.url, security);

  // $1 = tenant (bound by the scope), $2 = id, then one parameter per changed column.
  const params: unknown[] = [id];
  const assignments: string[] = [];
  for (const column of UPDATABLE_COLUMNS) {
    if (values[column] === undefined) continue;
    params.push(values[column]);
    assignments.push(`${column} = $${params.length + 1}`);
  }

  return scope.transaction(async (tx) => {
    const [row] = await tx.query<EndpointRow>(
      `UPDATE endpoints SET ${assignments.join(', ')}, updated_at = now()
        WHERE tenant_id = $1 AND id = $2
        RETURNING ${COLUMNS}`,
      params,
    );
    if (!row) return null;
    await writeAudit(tx, actor, {
      action: 'endpoint.update',
      targetType: 'endpoint',
      targetId: id,
      details: { fields: Object.keys(patch) },
    });
    return row;
  });
}

// ---------- breaker state (Redis) ----------

/** Breaker state per endpoint for list/detail. If Redis cannot be asked, 'unknown', never an error. */
export async function breakerStates(
  redis: Redis,
  ids: readonly string[],
): Promise<Map<string, BreakerSnapshot['state'] | 'unknown'>> {
  try {
    const snapshots = await breakerSnapshots(redis, ids);
    return new Map(ids.map((id) => [id, snapshots.get(id)?.state ?? 'closed']));
  } catch {
    return new Map(ids.map((id) => [id, 'unknown']));
  }
}

// ---------- pause / resume (BUILD_SPEC 5.10) ----------

/**
 * Pause: new deliveries are created as `parked`; pending and retrying ones are parked by the worker
 * when their message arrives (lazily), so pausing is one cheap UPDATE.
 */
export async function pauseEndpoint(
  scope: TenantScope,
  actor: Actor,
  id: string,
  reason: string | undefined,
): Promise<EndpointRow | null> {
  return scope.transaction(async (tx) => {
    const [row] = await tx.query<EndpointRow>(
      `UPDATE endpoints
          SET status = 'paused', pause_reason = $3, paused_at = COALESCE(paused_at, now()),
              updated_at = now()
        WHERE tenant_id = $1 AND id = $2
        RETURNING ${COLUMNS}`,
      [id, reason ?? null],
    );
    if (!row) return null;
    await writeAudit(tx, actor, {
      action: 'endpoint.pause',
      targetType: 'endpoint',
      targetId: id,
      details: { reason: reason ?? null },
    });
    return row;
  });
}

/** Releasing a large backlog happens in batches; the reconciler releases whatever is left. */
export const RELEASE_BATCH = 1000;

/** Resume: active again, and parked deliveries go back to Kafka through the outbox (reason release). */
export async function resumeEndpoint(
  scope: TenantScope,
  actor: Actor,
  id: string,
): Promise<(EndpointRow & { released: number }) | null> {
  return scope.transaction(async (tx) => {
    const [row] = await tx.query<EndpointRow>(
      `UPDATE endpoints
          SET status = 'active', pause_reason = NULL, paused_at = NULL, updated_at = now()
        WHERE tenant_id = $1 AND id = $2
        RETURNING ${COLUMNS}`,
      [id],
    );
    if (!row) return null;
    // CTE: picked once, so the batch size is a hard limit (see replayDeadForEndpoint).
    const released = await tx.query<{ id: string }>(
      `WITH picked AS (
         SELECT id FROM deliveries
          WHERE tenant_id = $1 AND endpoint_id = $2 AND status = 'parked'
          ORDER BY created_at, id
          LIMIT $3
            FOR UPDATE SKIP LOCKED
       )
       UPDATE deliveries d SET status = 'pending', updated_at = now()
         FROM picked
        WHERE d.tenant_id = $1 AND d.id = picked.id
        RETURNING d.id`,
      [id, RELEASE_BATCH],
    );
    const ids = released.map((r) => r.id);
    await enqueueForTenant(tx, ids, 'release');
    await writeAudit(tx, actor, {
      action: 'endpoint.resume',
      targetType: 'endpoint',
      targetId: id,
      details: { released: ids.length },
    });
    return { ...row, released: ids.length };
  });
}

// ---------- secret rotation (BUILD_SPEC 5.5) ----------

/**
 * Rotation with an overlap window: the current secret gets an expiry (now + overlap) instead of
 * disappearing, and a new current secret is created. Until the old one expires, every delivery carries
 * two signatures, so the customer can switch their server to the new secret at their own pace.
 */
export async function rotateSecret(
  scope: TenantScope,
  actor: Actor,
  id: string,
  overlapSeconds: number,
  security: EndpointSecurity,
): Promise<{ signing_secret: string; previous_secret_expires_at: Date | null } | null> {
  const signingSecret = generateSigningSecret();
  return scope.transaction(async (tx) => {
    const [endpoint] = await tx.query<{ id: string }>(
      `SELECT id FROM endpoints WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
      [id],
    );
    if (!endpoint) return null;

    // Active secrets (current and any still in an earlier overlap) expire at the latest now + overlap.
    const expiring = await tx.query<{ expires_at: Date }>(
      `UPDATE endpoint_secrets s
          SET expires_at = LEAST(COALESCE(s.expires_at, 'infinity'::timestamptz),
                                 now() + make_interval(secs => $3))
         FROM endpoints e
        WHERE e.id = s.endpoint_id AND e.tenant_id = $1 AND s.endpoint_id = $2
          AND (s.expires_at IS NULL OR s.expires_at > now())
        RETURNING s.expires_at`,
      [id, overlapSeconds],
    );
    await tx.query(
      `INSERT INTO endpoint_secrets (endpoint_id, secret_enc)
       SELECT id, $3 FROM endpoints WHERE tenant_id = $1 AND id = $2`,
      [id, encryptSecret(signingSecret, security.secretKey, endpointSecretContext(id))],
    );
    await writeAudit(tx, actor, {
      action: 'endpoint.rotate_secret',
      targetType: 'endpoint',
      targetId: id,
      details: { overlap_seconds: overlapSeconds },
    });
    const latest = expiring.reduce<Date | null>(
      (max, r) => (max === null || r.expires_at > max ? r.expires_at : max),
      null,
    );
    return { signing_secret: signingSecret, previous_secret_expires_at: latest };
  });
}

// ---------- test event ----------

/**
 * Sends a `hookrelay.test` event to THIS endpoint only (no fan-out to the tenant's other endpoints),
 * through the normal outbox path.
 */
export async function sendTestEvent(
  scope: TenantScope,
  actor: Actor,
  id: string,
): Promise<{ eventId: string; deliveries: number } | null> {
  return scope.transaction(async (tx) => {
    const [endpoint] = await tx.query<{ id: string; status: string }>(
      `SELECT id, status FROM endpoints WHERE tenant_id = $1 AND id = $2`,
      [id],
    );
    if (!endpoint) return null;
    const [event] = await tx.query<{ id: string }>(
      `INSERT INTO events (tenant_id, type, payload) VALUES ($1, 'hookrelay.test', $2) RETURNING id`,
      [{ message: 'This is a test event from HookRelay.', endpoint_id: id }],
    );
    if (!event) throw new Error('test event insert returned no row');
    const [delivery] = await tx.query<{ id: string; status: string }>(
      `INSERT INTO deliveries (tenant_id, event_id, endpoint_id, status)
       VALUES ($1, $2, $3, $4) RETURNING id, status`,
      [event.id, id, endpoint.status === 'paused' ? 'parked' : 'pending'],
    );
    if (delivery?.status === 'pending') await enqueueForTenant(tx, [delivery.id], 'initial');
    await writeAudit(tx, actor, {
      action: 'endpoint.test',
      targetType: 'endpoint',
      targetId: id,
      details: { event_id: event.id },
    });
    return { eventId: event.id, deliveries: 1 };
  });
}

// ---------- health ----------

export interface EndpointHealth {
  endpoint_id: string;
  status: 'active' | 'paused';
  breaker: {
    state: BreakerSnapshot['state'] | 'unknown';
    consecutive_failures: number;
    open_until: Date | null;
  };
  rate_limit: { per_sec: number; burst: number };
  last_hour: { attempts: number; succeeded: number; failed: number; success_rate: number | null };
  deliveries: Record<string, number>;
}

export async function endpointHealth(
  scope: TenantScope,
  redis: Redis,
  id: string,
): Promise<EndpointHealth> {
  const endpoint = await getEndpoint(scope, id);
  if (!endpoint) throw notFound('Endpoint');

  const [stats] = await scope.query<{ attempts: number; succeeded: number }>(
    `SELECT count(*)::int AS attempts, count(*) FILTER (WHERE a.outcome = 'success')::int AS succeeded
       FROM delivery_attempts a
       JOIN deliveries d ON d.id = a.delivery_id
      WHERE a.tenant_id = $1 AND d.tenant_id = $1 AND d.endpoint_id = $2
        AND a.started_at > now() - interval '1 hour' AND a.outcome <> 'in_flight'`,
    [id],
  );
  const counts = await scope.query<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM deliveries
      WHERE tenant_id = $1 AND endpoint_id = $2 GROUP BY status`,
    [id],
  );
  const deliveries: Record<string, number> = {
    pending: 0,
    in_flight: 0,
    retrying: 0,
    delivered: 0,
    dead: 0,
    parked: 0,
  };
  for (const row of counts) deliveries[row.status] = row.n;

  let breaker: EndpointHealth['breaker'] = {
    state: 'unknown',
    consecutive_failures: 0,
    open_until: null,
  };
  try {
    const snapshot = (await breakerSnapshots(redis, [id])).get(id);
    if (snapshot) {
      breaker = {
        state: snapshot.state,
        consecutive_failures: snapshot.failures,
        open_until: snapshot.openUntil,
      };
    }
  } catch {
    // Redis unreachable: report 'unknown' instead of failing the whole health call.
  }

  const attempts = stats?.attempts ?? 0;
  const succeeded = stats?.succeeded ?? 0;
  return {
    endpoint_id: id,
    status: endpoint.status,
    breaker,
    rate_limit: { per_sec: endpoint.rate_limit_per_sec, burst: endpoint.rate_limit_burst },
    last_hour: {
      attempts,
      succeeded,
      failed: attempts - succeeded,
      success_rate: attempts === 0 ? null : succeeded / attempts,
    },
    deliveries,
  };
}
