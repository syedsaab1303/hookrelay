import { randomBytes } from 'node:crypto';
import {
  createPool,
  encryptSecret,
  endpointSecretContext,
  generateSigningSecret,
  query,
  type Pool,
} from '@hookrelay/core';

/**
 * Rows for worker integration tests, written with plain SQL (the worker has no API code to reuse).
 * Every fixture gets its own tenant, so tests never see each other's rows.
 */

/** The key the test "worker" uses to decrypt the secrets these fixtures encrypt. */
export const TEST_SECRET_KEY: Buffer = randomBytes(32);

export function integrationPool(max = 20): Pool {
  const url = process.env['DATABASE_URL'];
  if (!url) throw new Error('DATABASE_URL must be set for integration tests');
  return createPool(url, { applicationName: 'hookrelay-worker-test', max, onError: () => {} });
}

export interface Fixture {
  tenantId: string;
  endpointId: string;
  eventId: string;
  deliveryId: string;
  /** Plaintext signing secrets, newest first (what the receiver would know). */
  secrets: string[];
  eventCreatedAt: Date;
}

export interface FixtureOptions {
  url?: string;
  ratePerSec?: number;
  burst?: number;
  endpointStatus?: 'active' | 'paused';
  timeoutMs?: number;
  deliveryStatus?: 'pending' | 'in_flight' | 'retrying' | 'delivered' | 'dead' | 'parked';
  /** Extra active secrets (rotation overlap); the first one is always created. */
  extraSecrets?: number;
  payload?: Record<string, unknown>;
}

export async function createFixture(pool: Pool, options: FixtureOptions = {}): Promise<Fixture> {
  const [tenant] = await query<{ id: string }>(
    pool,
    `INSERT INTO tenants (name) VALUES ($1) RETURNING id`,
    [`worker test ${Date.now()}`],
  );
  if (!tenant) throw new Error('tenant insert failed');

  const [endpoint] = await query<{ id: string }>(
    pool,
    `INSERT INTO endpoints (tenant_id, url, status, timeout_ms, rate_limit_per_sec, rate_limit_burst)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      tenant.id,
      options.url ?? 'http://127.0.0.1:9/never-called',
      options.endpointStatus ?? 'active',
      options.timeoutMs ?? 5_000,
      options.ratePerSec ?? 1000,
      options.burst ?? 5000,
    ],
  );
  if (!endpoint) throw new Error('endpoint insert failed');

  // Oldest first in the database, so the list we return (newest first) matches the worker's order.
  const secrets: string[] = [];
  for (let i = 0; i <= (options.extraSecrets ?? 0); i += 1) {
    const secret = generateSigningSecret();
    secrets.unshift(secret);
    await query(
      pool,
      `INSERT INTO endpoint_secrets (endpoint_id, secret_enc, created_at, expires_at)
       VALUES ($1, $2, now() - make_interval(secs => $3), $4)`,
      [
        endpoint.id,
        encryptSecret(secret, TEST_SECRET_KEY, endpointSecretContext(endpoint.id)),
        100 - i,
        // Older secrets expire in the future: the rotation overlap window.
        i < (options.extraSecrets ?? 0) ? new Date(Date.now() + 3_600_000) : null,
      ],
    );
  }

  const [event] = await query<{ id: string; created_at: Date }>(
    pool,
    `INSERT INTO events (tenant_id, type, payload) VALUES ($1, 'order.created', $2)
     RETURNING id, created_at`,
    [tenant.id, options.payload ?? { order_id: 'ord_42', amount: 49900, note: 'chai ☕' }],
  );
  if (!event) throw new Error('event insert failed');

  const [delivery] = await query<{ id: string }>(
    pool,
    `INSERT INTO deliveries (tenant_id, event_id, endpoint_id, status) VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [tenant.id, event.id, endpoint.id, options.deliveryStatus ?? 'pending'],
  );
  if (!delivery) throw new Error('delivery insert failed');

  return {
    tenantId: tenant.id,
    endpointId: endpoint.id,
    eventId: event.id,
    deliveryId: delivery.id,
    secrets,
    eventCreatedAt: event.created_at,
  };
}

export interface DeliveryRow {
  status: string;
  attempt_count: number;
  round: number;
  round_attempts: number;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  last_status_code: number | null;
  last_error: string | null;
  delivered_at: Date | null;
  next_attempt_at: Date | null;
  dead_at: Date | null;
  defer_reason: string | null;
}

export async function deliveryRow(pool: Pool, deliveryId: string): Promise<DeliveryRow> {
  const [row] = await query<DeliveryRow>(
    pool,
    `SELECT status, attempt_count, round, round_attempts, lease_owner, lease_expires_at,
            last_status_code, last_error, delivered_at, next_attempt_at, dead_at,
            defer_reason
       FROM deliveries WHERE id = $1`,
    [deliveryId],
  );
  if (!row) throw new Error(`delivery ${deliveryId} not found`);
  return row;
}

export interface AttemptRow {
  id: string;
  tenant_id: string;
  attempt_no: number;
  round: number;
  outcome: string;
  status_code: number | null;
  latency_ms: number | null;
  error_class: string | null;
  response_snippet: string | null;
  started_at: Date;
  finished_at: Date | null;
}

export async function attemptRows(pool: Pool, deliveryId: string): Promise<AttemptRow[]> {
  return query<AttemptRow>(
    pool,
    `SELECT id, tenant_id, attempt_no, round, outcome, status_code, latency_ms, error_class,
            response_snippet, started_at, finished_at
       FROM delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_no`,
    [deliveryId],
  );
}

/** Another delivery (with its own event) to the same endpoint as `f`. */
export async function extraDelivery(pool: Pool, f: Fixture): Promise<Fixture> {
  const [event] = await query<{ id: string; created_at: Date }>(
    pool,
    `INSERT INTO events (tenant_id, type, payload) VALUES ($1, 'order.created', '{}') RETURNING id, created_at`,
    [f.tenantId],
  );
  const [delivery] = await query<{ id: string }>(
    pool,
    `INSERT INTO deliveries (tenant_id, event_id, endpoint_id, status) VALUES ($1, $2, $3, 'pending')
     RETURNING id`,
    [f.tenantId, event?.id, f.endpointId],
  );
  if (!event || !delivery) throw new Error('extra delivery insert failed');
  return { ...f, eventId: event.id, deliveryId: delivery.id, eventCreatedAt: event.created_at };
}
