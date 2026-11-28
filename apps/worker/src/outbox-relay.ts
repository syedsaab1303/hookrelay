import {
  query,
  withTransaction,
  type KafkaProducer,
  type Logger,
  type Pool,
} from '@hookrelay/core';

/**
 * Outbox relay (BUILD_SPEC 5.1): moves outbox rows written at ingest into Kafka.
 *
 * One batch, inside one transaction:
 *   1. SELECT unpublished rows ... FOR UPDATE SKIP LOCKED   (lock them; other relays skip them)
 *   2. publish them to Kafka and wait for the broker's ack
 *   3. UPDATE ... SET published_at = now(), then COMMIT
 *
 * If the process dies after 2 and before 3, the transaction rolls back, the rows are still
 * unpublished and the next batch sends them again: a DUPLICATE message, never a LOST one.
 * That is why consumers must be idempotent (M2).
 */

interface OutboxRow {
  id: string; // bigserial arrives as a string from pg
  topic: string;
  key: string;
  payload: unknown;
}

export interface RelayBatchOptions {
  batchSize: number;
  /** Relay only these topics (tests use a private topic). Default: all topics. */
  topics?: readonly string[] | undefined;
  /** Test hook: runs after Kafka acknowledged the batch, before the rows are marked published. */
  afterPublish?: (() => Promise<void>) | undefined;
}

/** Publishes one batch. Returns how many rows were published (0 when the outbox is empty). */
export async function relayOutboxBatch(
  pool: Pool,
  producer: KafkaProducer,
  options: RelayBatchOptions,
): Promise<number> {
  return withTransaction(pool, async (client) => {
    // SKIP LOCKED: rows another relay is publishing right now are skipped, not waited for,
    // so any number of workers can run this loop without sending the same row twice at once.
    const rows = await query<OutboxRow>(
      client,
      `SELECT id, topic, key, payload
         FROM outbox
        WHERE published_at IS NULL
          AND ($2::text[] IS NULL OR topic = ANY ($2::text[]))
        ORDER BY id
        LIMIT $1
          FOR UPDATE SKIP LOCKED`,
      [options.batchSize, options.topics ?? null],
    );
    if (rows.length === 0) return 0;

    await producer.sendBatch({ topicMessages: groupByTopic(rows) });
    await options.afterPublish?.();

    await query(client, 'UPDATE outbox SET published_at = now() WHERE id = ANY ($1::bigint[])', [
      rows.map((row) => row.id),
    ]);
    return rows.length;
  });
}

/** Keeps outbox order (by id) within each topic. */
function groupByTopic(rows: OutboxRow[]) {
  const byTopic = new Map<
    string,
    { key: string; value: string; headers: Record<string, string> }[]
  >();
  for (const row of rows) {
    const messages = byTopic.get(row.topic) ?? [];
    messages.push({
      key: row.key,
      value: JSON.stringify(row.payload),
      headers: { 'x-hookrelay-outbox-id': row.id },
    });
    byTopic.set(row.topic, messages);
  }
  return [...byTopic].map(([topic, messages]) => ({ topic, messages }));
}

/** Deletes published rows older than `olderThanHours`, at most `limit` per call. */
export async function deletePublishedOutbox(
  pool: Pool,
  olderThanHours: number,
  limit = 1000,
): Promise<number> {
  const rows = await query<{ id: string }>(
    pool,
    `WITH picked AS (
       SELECT id FROM outbox
        WHERE published_at < now() - make_interval(hours => $1)
        ORDER BY id LIMIT $2
     )
     DELETE FROM outbox USING picked WHERE outbox.id = picked.id
     RETURNING outbox.id`,
    [olderThanHours, limit],
  );
  return rows.length;
}

export interface OutboxRelayLoop {
  stop(): Promise<void>;
}

/**
 * Runs the relay forever: when a batch was full it goes again at once, otherwise it waits
 * `pollMs`. After a failure (e.g. Kafka down) it waits longer and retries; rows stay in the outbox.
 * Once a minute it deletes published rows older than 24 h.
 */
export function startOutboxRelay(deps: {
  pool: Pool;
  producer: KafkaProducer;
  logger: Logger;
  pollMs: number;
  batchSize: number;
}): OutboxRelayLoop {
  const logger = deps.logger.child({ loop: 'outbox-relay' });
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> = Promise.resolve();
  let lastCleanup = 0;

  const tick = async (): Promise<void> => {
    let delay = deps.pollMs;
    try {
      const published = await relayOutboxBatch(deps.pool, deps.producer, {
        batchSize: deps.batchSize,
      });
      if (published > 0) logger.info({ published }, 'outbox batch published');
      if (published === deps.batchSize) delay = 0;

      if (Date.now() - lastCleanup > 60_000) {
        lastCleanup = Date.now();
        const deleted = await deletePublishedOutbox(deps.pool, 24);
        if (deleted > 0) logger.info({ deleted }, 'old published outbox rows deleted');
      }
    } catch (err) {
      delay = deps.pollMs * 10;
      logger.warn(
        { err },
        'outbox relay batch failed; rows stay in the outbox and will be retried',
      );
    }
    if (!stopped) timer = setTimeout(schedule, delay);
  };

  const schedule = () => {
    current = tick();
  };
  schedule();

  return {
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      await current; // let an in-flight batch finish (commit or roll back) before shutting down
    },
  };
}
