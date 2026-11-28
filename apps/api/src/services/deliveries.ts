import { toPage, TOPICS, type DeliveryMessage, type TenantScope } from '@hookrelay/core';
import { HttpError, notFound } from '../errors';
import { writeAudit, type Actor } from './audit';
import { parseCursor } from './cursor';

/**
 * Deliveries: one row per (event, endpoint). Read by viewers (the dead-letter list is
 * `?status=dead`), replayed by operators (BUILD_SPEC 5.11).
 */

const COLUMNS = `d.id, d.event_id, d.endpoint_id, d.status, d.attempt_count, d.round, d.round_attempts,
                 d.next_attempt_at, d.defer_reason, d.last_status_code, d.last_error, d.delivered_at, d.dead_at,
                 d.created_at, d.updated_at, d.created_at::text AS cursor_created_at`;

export interface DeliveryRow {
  id: string;
  event_id: string;
  endpoint_id: string;
  status: 'pending' | 'in_flight' | 'retrying' | 'delivered' | 'dead' | 'parked';
  attempt_count: number;
  round: number;
  round_attempts: number;
  next_attempt_at: Date | null;
  defer_reason: 'breaker_open' | 'rate_limited' | 'secret_unavailable' | null;
  last_status_code: number | null;
  last_error: string | null;
  delivered_at: Date | null;
  dead_at: Date | null;
  created_at: Date;
  updated_at: Date;
  cursor_created_at: string;
}

export async function listDeliveries(
  scope: TenantScope,
  options: {
    limit: number;
    cursor?: string | undefined;
    status?: DeliveryRow['status'] | undefined;
    endpoint_id?: string | undefined;
    event_id?: string | undefined;
  },
): Promise<{ page: DeliveryRow[]; nextCursor: string | null }> {
  const cursor = parseCursor(options.cursor);
  const rows = await scope.query<DeliveryRow>(
    `SELECT ${COLUMNS}
       FROM deliveries d
      WHERE d.tenant_id = $1
        AND ($2::text IS NULL OR d.status = $2::text)
        AND ($3::uuid IS NULL OR d.endpoint_id = $3::uuid)
        AND ($4::uuid IS NULL OR d.event_id = $4::uuid)
        AND ($5::timestamptz IS NULL OR (d.created_at, d.id) < ($5::timestamptz, $6::uuid))
      ORDER BY d.created_at DESC, d.id DESC
      LIMIT $7`,
    [
      options.status ?? null,
      options.endpoint_id ?? null,
      options.event_id ?? null,
      cursor?.createdAt ?? null,
      cursor?.id ?? null,
      options.limit + 1,
    ],
  );
  return toPage(rows, options.limit);
}

export interface AttemptRow {
  attempt_no: number;
  round: number;
  outcome:
    | 'in_flight'
    | 'success'
    | 'http_error'
    | 'timeout'
    | 'network_error'
    | 'ssrf_blocked'
    | 'lease_expired';
  status_code: number | null;
  latency_ms: number | null;
  error_class: string | null;
  response_snippet: string | null;
  started_at: Date;
  finished_at: Date | null;
}

/** The delivery with every attempt of every round, oldest first. Null if not in this tenant. */
export async function getDeliveryDetail(
  scope: TenantScope,
  id: string,
): Promise<(DeliveryRow & { attempts: AttemptRow[] }) | null> {
  const [delivery] = await scope.query<DeliveryRow>(
    `SELECT ${COLUMNS} FROM deliveries d WHERE d.tenant_id = $1 AND d.id = $2`,
    [id],
  );
  if (!delivery) return null;
  const attempts = await scope.query<AttemptRow>(
    `SELECT attempt_no, round, outcome, status_code, latency_ms, error_class, response_snippet,
            started_at, finished_at
       FROM delivery_attempts
      WHERE tenant_id = $1 AND delivery_id = $2
      ORDER BY attempt_no`,
    [id],
  );
  return { ...delivery, attempts };
}

/**
 * Replay = a NEW ROUND: status pending, round + 1, round_attempts 0 (the retry budget starts again),
 * while attempt_count and the attempt history are kept. Then the usual outbox path, reason "replay".
 * Only `dead` deliveries can be replayed.
 */
const REPLAY_SET = `status = 'pending', round = round + 1, round_attempts = 0, dead_at = NULL,
                    next_attempt_at = NULL, last_error = NULL, updated_at = now()`;

/** One outbox row per delivery, inside the tenant (TenantScope binds $1). */
export async function enqueueForTenant(
  tx: TenantScope,
  deliveryIds: readonly string[],
  reason: DeliveryMessage['reason'],
): Promise<void> {
  if (deliveryIds.length === 0) return;
  await tx.query(
    `INSERT INTO outbox (topic, key, payload)
     SELECT $3, d.endpoint_id::text,
            jsonb_build_object('delivery_id', d.id, 'tenant_id', d.tenant_id,
                               'endpoint_id', d.endpoint_id, 'round', d.round, 'reason', $4::text)
       FROM deliveries d
      WHERE d.tenant_id = $1 AND d.id = ANY ($2::uuid[])
      ORDER BY d.id`,
    [deliveryIds, TOPICS.deliveries, reason],
  );
}

export async function replayDelivery(
  scope: TenantScope,
  actor: Actor,
  id: string,
): Promise<DeliveryRow> {
  return scope.transaction(async (tx) => {
    const [replayed] = await tx.query<DeliveryRow>(
      `UPDATE deliveries d SET ${REPLAY_SET}
        WHERE d.tenant_id = $1 AND d.id = $2 AND d.status = 'dead'
        RETURNING ${COLUMNS}`,
      [id],
    );
    if (!replayed) {
      const [existing] = await tx.query<{ status: string }>(
        `SELECT status FROM deliveries WHERE tenant_id = $1 AND id = $2`,
        [id],
      );
      if (!existing) throw notFound('Delivery');
      throw new HttpError(
        409,
        'not_dead',
        `Only dead deliveries can be replayed; this one is ${existing.status}`,
      );
    }
    await enqueueForTenant(tx, [replayed.id], 'replay');
    await writeAudit(tx, actor, {
      action: 'delivery.replay',
      targetType: 'delivery',
      targetId: replayed.id,
      details: { round: replayed.round },
    });
    return replayed;
  });
}

/** Bulk replay of an endpoint's dead deliveries, oldest first, at most `max` (hard cap 1000). */
export async function replayDeadForEndpoint(
  scope: TenantScope,
  actor: Actor,
  endpointId: string,
  max: number,
): Promise<string[]> {
  return scope.transaction(async (tx) => {
    const [endpoint] = await tx.query<{ id: string }>(
      `SELECT id FROM endpoints WHERE tenant_id = $1 AND id = $2`,
      [endpointId],
    );
    if (!endpoint) throw notFound('Endpoint');

    // The rows are picked in a CTE, evaluated exactly once. With "WHERE id IN (SELECT ... LIMIT n)"
    // the planner may run the subquery more than once and update MORE than n rows (seen in CI).
    const rows = await tx.query<{ id: string }>(
      `WITH picked AS (
         SELECT id FROM deliveries
          WHERE tenant_id = $1 AND endpoint_id = $2 AND status = 'dead'
          ORDER BY dead_at, id
          LIMIT $3
            FOR UPDATE SKIP LOCKED
       )
       UPDATE deliveries d SET ${REPLAY_SET}
         FROM picked
        WHERE d.tenant_id = $1 AND d.id = picked.id
        RETURNING d.id`,
      [endpointId, Math.min(max, 1000)],
    );
    const ids = rows.map((row) => row.id);
    await enqueueForTenant(tx, ids, 'replay');
    await writeAudit(tx, actor, {
      action: 'endpoint.replay_dead',
      targetType: 'endpoint',
      targetId: endpointId,
      details: { replayed: ids.length, max },
    });
    return ids;
  });
}
