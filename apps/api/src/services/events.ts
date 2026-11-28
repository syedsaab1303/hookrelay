import {
  requestHash,
  toPage,
  TOPICS,
  type IngestEventInput,
  type TenantScope,
} from '@hookrelay/core';
import { HttpError } from '../errors';
import { parseCursor } from './cursor';

export interface IngestResult {
  eventId: string;
  /** Number of deliveries created for the event (pending + parked). */
  deliveries: number;
  /** True when an Idempotency-Key matched an earlier identical request: nothing new was written. */
  replayed: boolean;
}

/**
 * POST /v1/events, in ONE database transaction (BUILD_SPEC 5.1):
 *   1. insert the event (or detect an Idempotency-Key we have already seen)
 *   2. fan out: one delivery per endpoint whose event_types match ('*' matches all);
 *      `parked` if the endpoint is paused, otherwise `pending`
 *   3. one outbox row per pending delivery: the Kafka message, waiting to be published (Part 1.4)
 * Either all three are saved, or none is. That is the transactional outbox: we never write to Kafka
 * here, so "saved in the DB but lost on the way to Kafka" cannot happen.
 */
export async function ingestEvent(
  scope: TenantScope,
  input: IngestEventInput,
  idempotencyKey: string | undefined,
): Promise<IngestResult> {
  const hash = idempotencyKey === undefined ? null : requestHash(input);

  return scope.transaction(async (tx) => {
    // ON CONFLICT DO NOTHING is the race-safe "check then insert": if two requests with the same key
    // arrive together, the second INSERT waits for the first to commit, then inserts nothing.
    // A NULL key never conflicts (NULLs are distinct in a UNIQUE index).
    const [inserted] = await tx.query<{ id: string }>(
      `INSERT INTO events (tenant_id, type, payload, idempotency_key, request_hash)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [input.type, input.payload, idempotencyKey ?? null, hash],
    );

    if (!inserted) {
      if (idempotencyKey === undefined || hash === null) {
        throw new Error('events insert returned no row without an idempotency key');
      }
      return replayEarlierEvent(tx, idempotencyKey, hash);
    }

    const deliveries = await tx.query<{ id: string }>(
      `INSERT INTO deliveries (tenant_id, event_id, endpoint_id, status)
       SELECT $1, $2, e.id, CASE WHEN e.status = 'paused' THEN 'parked' ELSE 'pending' END
         FROM endpoints e
        WHERE e.tenant_id = $1
          AND ('*' = ANY (e.event_types) OR $3 = ANY (e.event_types))
       RETURNING id`,
      [inserted.id, input.type],
    );

    // The outbox row IS the Kafka message, stored in the same transaction. Key = endpoint_id, so all
    // first attempts for one endpoint land on the same partition (in order).
    await tx.query(
      `INSERT INTO outbox (topic, key, payload)
       SELECT $3, d.endpoint_id::text,
              jsonb_build_object('delivery_id', d.id, 'tenant_id', d.tenant_id,
                                 'endpoint_id', d.endpoint_id, 'round', d.round, 'reason', 'initial')
         FROM deliveries d
        WHERE d.tenant_id = $1 AND d.event_id = $2 AND d.status = 'pending'
        ORDER BY d.id`,
      [inserted.id, TOPICS.deliveries],
    );

    return { eventId: inserted.id, deliveries: deliveries.length, replayed: false };
  });
}

/** Same key + same body: return the original event. Same key + different body: 422. */
async function replayEarlierEvent(
  tx: TenantScope,
  idempotencyKey: string,
  hash: Buffer,
): Promise<IngestResult> {
  const [earlier] = await tx.query<{ id: string; request_hash: Buffer | null; deliveries: number }>(
    `SELECT e.id, e.request_hash,
            (SELECT count(*)::int FROM deliveries d
              WHERE d.tenant_id = $1 AND d.event_id = e.id) AS deliveries
       FROM events e
      WHERE e.tenant_id = $1 AND e.idempotency_key = $2`,
    [idempotencyKey],
  );
  if (!earlier) throw new Error('idempotency conflict but the earlier event was not found');

  if (earlier.request_hash === null || !earlier.request_hash.equals(hash)) {
    throw new HttpError(
      422,
      'idempotency_key_reuse',
      'This Idempotency-Key was already used with a different request body',
    );
  }
  return { eventId: earlier.id, deliveries: earlier.deliveries, replayed: true };
}

export interface EventRow {
  id: string;
  type: string;
  idempotency_key: string | null;
  created_at: Date;
  cursor_created_at: string;
}

export async function listEvents(
  scope: TenantScope,
  options: {
    limit: number;
    cursor?: string | undefined;
    type?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
): Promise<{ page: EventRow[]; nextCursor: string | null }> {
  const cursor = parseCursor(options.cursor);
  // The payload is not listed: it can be large. The detail endpoint returns it.
  const rows = await scope.query<EventRow>(
    `SELECT id, type, idempotency_key, created_at, created_at::text AS cursor_created_at
       FROM events
      WHERE tenant_id = $1
        AND ($2::text IS NULL OR type = $2::text)
        AND ($3::timestamptz IS NULL OR created_at >= $3::timestamptz)
        AND ($4::timestamptz IS NULL OR created_at < $4::timestamptz)
        AND ($5::timestamptz IS NULL OR (created_at, id) < ($5::timestamptz, $6::uuid))
      ORDER BY created_at DESC, id DESC
      LIMIT $7`,
    [
      options.type ?? null,
      options.from ?? null,
      options.to ?? null,
      cursor?.createdAt ?? null,
      cursor?.id ?? null,
      options.limit + 1,
    ],
  );
  return toPage(rows, options.limit);
}

export interface EventDetail {
  id: string;
  type: string;
  idempotency_key: string | null;
  created_at: Date;
  payload: Record<string, unknown>;
  deliveries: {
    id: string;
    endpoint_id: string;
    status: 'pending' | 'in_flight' | 'retrying' | 'delivered' | 'dead' | 'parked';
    attempt_count: number;
    last_status_code: number | null;
    updated_at: Date;
  }[];
}

/** The event with its payload and one line per delivery. Null if not in this tenant. */
export async function getEventDetail(scope: TenantScope, id: string): Promise<EventDetail | null> {
  const [event] = await scope.query<Omit<EventDetail, 'deliveries'>>(
    `SELECT id, type, idempotency_key, created_at, payload
       FROM events WHERE tenant_id = $1 AND id = $2`,
    [id],
  );
  if (!event) return null;
  const deliveries = await scope.query<EventDetail['deliveries'][number]>(
    `SELECT id, endpoint_id, status, attempt_count, last_status_code, updated_at
       FROM deliveries WHERE tenant_id = $1 AND event_id = $2
      ORDER BY created_at, id`,
    [id],
  );
  return { ...event, deliveries };
}
