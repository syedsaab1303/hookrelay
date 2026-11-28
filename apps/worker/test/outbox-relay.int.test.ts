import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  createKafka,
  createLogger,
  createPool,
  createProducer,
  loadConfig,
  query,
  type Kafka,
  type KafkaAdmin,
  type KafkaProducer,
  type Pool,
} from '@hookrelay/core';
import { workerConfigSchema } from '../src/config';
import { deletePublishedOutbox, relayOutboxBatch } from '../src/outbox-relay';

/**
 * Integration: real PostgreSQL and Kafka. Each run uses a private topic, so it does not race with
 * a worker you may have running in `pnpm dev`.
 */
describe('outbox relay', () => {
  let pool: Pool;
  let kafka: Kafka;
  let admin: KafkaAdmin;
  let producer: KafkaProducer;
  const topic = `test.outbox.${Date.now()}`;

  beforeAll(async () => {
    const config = loadConfig(workerConfigSchema);
    pool = createPool(config.DATABASE_URL, {
      applicationName: 'hookrelay-test',
      onError: () => {},
    });
    kafka = createKafka({
      brokers: config.KAFKA_BROKERS,
      clientId: 'hookrelay-test',
      logger: createLogger({ service: 'worker-test', level: 'silent' }),
    });
    admin = kafka.admin();
    await admin.connect();
    await admin.createTopics({ topics: [{ topic, numPartitions: 1, replicationFactor: 1 }] });
    producer = createProducer(kafka);
    await producer.connect();
  }, 60_000);

  afterAll(async () => {
    await query(pool, 'DELETE FROM outbox WHERE topic = $1', [topic]);
    await admin.deleteTopics({ topics: [topic] }).catch(() => {});
    await Promise.allSettled([producer.disconnect(), admin.disconnect()]);
    await pool.end();
  });

  /** Inserts outbox rows for the private topic; returns their delivery ids. */
  async function addRows(n: number): Promise<string[]> {
    const ids = Array.from({ length: n }, () => randomUUID());
    for (const id of ids) {
      await query(pool, 'INSERT INTO outbox (topic, key, payload) VALUES ($1, $2, $3)', [
        topic,
        'endpoint-1',
        { delivery_id: id, reason: 'initial' },
      ]);
    }
    return ids;
  }

  const unpublished = async () => {
    const [row] = await query<{ n: number }>(
      pool,
      'SELECT count(*)::int AS n FROM outbox WHERE topic = $1 AND published_at IS NULL',
      [topic],
    );
    return row?.n ?? -1;
  };

  /** Reads the whole private topic from the beginning until `expected` messages arrived. */
  async function readTopic(expected: number): Promise<string[]> {
    const consumer = kafka.consumer({
      kafkaJS: { groupId: `test-${randomUUID()}`, fromBeginning: true, autoCommit: false },
    });
    const seen: string[] = [];
    await consumer.connect();
    await consumer.subscribe({ topics: [topic] });
    await consumer.run({
      eachMessage: async ({ message }) => {
        const body = JSON.parse(message.value?.toString('utf8') ?? '{}') as { delivery_id: string };
        seen.push(body.delivery_id);
      },
    });
    const deadline = Date.now() + 30_000;
    while (seen.length < expected && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await consumer.disconnect();
    return seen;
  }

  it('crash between publish and mark: messages are duplicated, never lost', async () => {
    const ids = await addRows(3);

    // 1. Publish succeeds, then the process "dies" before marking the rows.
    await expect(
      relayOutboxBatch(pool, producer, {
        batchSize: 100,
        topics: [topic],
        afterPublish: async () => {
          throw new Error('simulated crash after publish');
        },
      }),
    ).rejects.toThrow('simulated crash');
    expect(await unpublished()).toBe(3); // rolled back: still waiting

    // 2. The next run publishes them again and marks them.
    expect(await relayOutboxBatch(pool, producer, { batchSize: 100, topics: [topic] })).toBe(3);
    expect(await unpublished()).toBe(0);

    // 3. Nothing left to do.
    expect(await relayOutboxBatch(pool, producer, { batchSize: 100, topics: [topic] })).toBe(0);

    // Kafka has every message, each exactly twice: duplicates yes, loss no.
    const seen = await readTopic(6);
    expect(seen).toHaveLength(6);
    for (const id of ids) {
      expect(seen.filter((s) => s === id)).toHaveLength(2);
    }
  }, 60_000);

  it('two relays at once never take the same rows (FOR UPDATE SKIP LOCKED)', async () => {
    await addRows(5);
    // Hold the first relay's lock open while the second one runs.
    let releaseFirst: () => void = () => {};
    const firstHolding = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = relayOutboxBatch(pool, producer, {
      batchSize: 3,
      topics: [topic],
      afterPublish: () => firstHolding,
    });
    // Give the first relay time to lock its 3 rows.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const second = await relayOutboxBatch(pool, producer, { batchSize: 100, topics: [topic] });
    releaseFirst();

    expect(await first).toBe(3);
    expect(second).toBe(2); // skipped the 3 locked rows instead of waiting or re-sending them
    expect(await unpublished()).toBe(0);
  }, 60_000);

  it('deletes published rows older than 24 h and keeps newer ones', async () => {
    await query(
      pool,
      `INSERT INTO outbox (topic, key, payload, published_at)
       VALUES ($1, 'k', '{"age":"old"}', now() - interval '25 hours'),
              ($1, 'k', '{"age":"new"}', now() - interval '1 hour')`,
      [topic],
    );
    await deletePublishedOutbox(pool, 24);
    const rows = await query<{ age: string }>(
      pool,
      `SELECT payload->>'age' AS age FROM outbox WHERE topic = $1 AND payload ? 'age'`,
      [topic],
    );
    expect(rows.map((r) => r.age)).toEqual(['new']);
  });
});
