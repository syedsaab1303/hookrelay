import {
  checkEndpointUrl,
  encryptSecret,
  endpointSecretContext,
  generateSigningSecret,
  toPage,
  type CreateEndpointInput,
  type TenantScope,
  type UpdateEndpointInput,
} from '@hookrelay/core';
import { badRequest } from '../errors';
import { writeAudit, type Actor } from './audit';
import { parseCursor } from './cursor';

export interface EndpointSecurity {
  /** Key for encrypting signing secrets at rest (SECRET_ENC_KEY). */
  secretKey: Buffer;
  /** Hosts allowed to use http and any port (development only). */
  devAllowHosts: readonly string[];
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

/** Validates the URL and returns its normalised form (e.g. lower-case host). */
function normaliseUrl(raw: string, devAllowHosts: readonly string[]): string {
  const result = checkEndpointUrl(raw, { devAllowHosts });
  if (!result.ok) throw badRequest('invalid_url', result.reason);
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
  const url = normaliseUrl(input.url, security.devAllowHosts);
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
  if (patch.url !== undefined) values.url = normaliseUrl(patch.url, security.devAllowHosts);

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
