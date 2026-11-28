import { query, type Pool, type PoolClient } from './db';
import { TOPICS } from './kafka';
import type { DeliveryMessage } from './messages';

/**
 * Re-enqueueing a delivery always goes through the outbox, the same path as ingest (BUILD_SPEC 5.4,
 * 5.9-5.11): a retry, a reconcile, a release after resume and a replay all become an outbox row that
 * the relay publishes to `deliveries.v1`. One path, one set of guarantees.
 *
 * The pointer is built from the delivery row in SQL (current round, tenant and endpoint), never from
 * what the caller believes.
 */
type Db = Pool | PoolClient;

/** Inserts one `deliveries.v1` outbox row per given delivery. Returns the ids that were enqueued. */
export async function enqueueDeliveries(
  db: Db,
  deliveryIds: readonly string[],
  reason: DeliveryMessage['reason'],
  options: { onlyStatus?: 'retrying' | 'pending' } = {},
): Promise<string[]> {
  if (deliveryIds.length === 0) return [];
  const rows = await query<{ delivery_id: string }>(
    db,
    `INSERT INTO outbox (topic, key, payload)
     SELECT $2, d.endpoint_id::text,
            jsonb_build_object('delivery_id', d.id, 'tenant_id', d.tenant_id,
                               'endpoint_id', d.endpoint_id, 'round', d.round, 'reason', $3::text)
       FROM deliveries d
      WHERE d.id = ANY ($1::uuid[])
        AND ($4::text IS NULL OR d.status = $4::text)
      ORDER BY d.id
     RETURNING payload->>'delivery_id' AS delivery_id`,
    [deliveryIds, TOPICS.deliveries, reason, options.onlyStatus ?? null],
  );
  return rows.map((row) => row.delivery_id);
}

/**
 * The dead-letter record for a delivery that ran out of attempts (BUILD_SPEC 5.11), written in the
 * SAME transaction as the status change to `dead`. Metadata only, never the payload.
 */
export async function enqueueDeadLetter(db: Db, deliveryId: string): Promise<void> {
  await query(
    db,
    `INSERT INTO outbox (topic, key, payload)
     SELECT $2, d.endpoint_id::text,
            jsonb_build_object('delivery_id', d.id, 'tenant_id', d.tenant_id,
                               'endpoint_id', d.endpoint_id, 'event_id', d.event_id,
                               'round', d.round, 'attempt_count', d.attempt_count,
                               'last_status_code', d.last_status_code, 'last_error', d.last_error,
                               'dead_at', d.dead_at)
       FROM deliveries d
      WHERE d.id = $1`,
    [deliveryId, TOPICS.deliveriesDlq],
  );
}
