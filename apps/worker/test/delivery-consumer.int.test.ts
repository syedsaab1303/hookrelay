import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  createKafka,
  createLogger,
  createProducer,
  loadConfig,
  type DeliveryMessage,
  type Kafka,
  type KafkaAdmin,
  type KafkaProducer,
} from '@hookrelay/core';
import { workerConfigSchema } from '../src/config';
import { startDeliveryConsumer, type DeliveryConsumer } from '../src/delivery-consumer';
import type { ProcessResult } from '../src/process-message';

/**
 * Integration: the consumer against real Kafka, on private topics and a private group (so it never
 * races a `pnpm dev` worker). The message handler is a fake: this is about offsets, the DLQ and
 * redelivery, not about HTTP.
 */
describe('delivery consumer (Kafka)', () => {
  let kafka: Kafka;
  let admin: KafkaAdmin;
  let producer: KafkaProducer;
  const run = Date.now();
  const topic = `test.deliveries.${run}`;
  const dlqTopic = `test.deliveries.dlq.${run}`;

  beforeAll(async () => {
    const config = loadConfig(workerConfigSchema.pick({ KAFKA_BROKERS: true }), process.env);
    kafka = createKafka({
      brokers: config.KAFKA_BROKERS,
      clientId: 'hookrelay-test',
      logger: createLogger({ service: 'worker-test', level: 'silent' }),
    });
    admin = kafka.admin();
    await admin.connect();
    await admin.createTopics({
      topics: [
        { topic, numPartitions: 1, replicationFactor: 1 },
        { topic: dlqTopic, numPartitions: 1, replicationFactor: 1 },
      ],
    });
    producer = createProducer(kafka);
    await producer.connect();
  }, 60_000);

  afterAll(async () => {
    await admin.deleteTopics({ topics: [topic, dlqTopic] }).catch(() => {});
    await Promise.allSettled([producer.disconnect(), admin.disconnect()]);
  });

  const pointer = (): DeliveryMessage => ({
    delivery_id: randomUUID(),
    tenant_id: randomUUID(),
    endpoint_id: randomUUID(),
    round: 1,
    reason: 'initial',
  });

  async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 30_000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  async function committedOffset(groupId: string): Promise<string | undefined> {
    const offsets = await admin.fetchOffsets({ groupId, topics: [topic] });
    return offsets[0]?.partitions[0]?.offset;
  }

  async function startConsumer(
    groupId: string,
    handle: (message: DeliveryMessage) => Promise<ProcessResult>,
  ): Promise<DeliveryConsumer> {
    return startDeliveryConsumer({
      kafka,
      producer,
      logger: createLogger({ service: 'worker-test', level: 'silent' }),
      groupId,
      sessionTimeoutMs: 10_000,
      concurrency: 1,
      handle,
      topic,
      dlqTopic,
      errorBackoffMs: 50,
    });
  }

  it('handles valid messages, moves invalid ones to the DLQ, and commits after each', async () => {
    const groupId = `test-${randomUUID()}`;
    const handled: string[] = [];
    const consumer = await startConsumer(groupId, async (message) => {
      handled.push(message.delivery_id);
      return { kind: 'skipped', reason: 'not_found' };
    });

    const good = pointer();
    await producer.send({
      topic,
      messages: [
        { key: good.endpoint_id, value: JSON.stringify(good) },
        { key: 'k', value: 'this is not json' },
      ],
    });

    await waitFor(async () => (await committedOffset(groupId)) === '2', 'offset 2 committed');
    await consumer.stop();
    expect(handled).toEqual([good.delivery_id]);

    // The invalid message is on the DLQ topic, unchanged, with the reason in a header.
    const dlq: { value: string; error: string | undefined }[] = [];
    const reader = kafka.consumer({
      kafkaJS: { groupId: `test-${randomUUID()}`, fromBeginning: true, autoCommit: false },
    });
    await reader.connect();
    await reader.subscribe({ topics: [dlqTopic] });
    await reader.run({
      eachMessage: async ({ message }) => {
        dlq.push({
          value: message.value?.toString('utf8') ?? '',
          error: message.headers?.['x-error']?.toString(),
        });
      },
    });
    await waitFor(() => dlq.length === 1, 'the DLQ message');
    await reader.disconnect();
    expect(dlq).toEqual([{ value: 'this is not json', error: 'invalid_json' }]);
  }, 90_000);

  it('an unexpected error does not commit: the same message is delivered again', async () => {
    const groupId = `test-${randomUUID()}`;
    const message = pointer();
    let calls = 0;
    const consumer = await startConsumer(groupId, async (m) => {
      if (m.delivery_id !== message.delivery_id) return { kind: 'skipped', reason: 'not_found' };
      calls += 1;
      if (calls === 1) throw new Error('database is down');
      return { kind: 'skipped', reason: 'already_delivered' };
    });
    const before = await admin.fetchTopicOffsets(topic);
    const end = before[0]?.high ?? '0';

    await producer.send({
      topic,
      messages: [{ key: message.endpoint_id, value: JSON.stringify(message) }],
    });

    const expected = (BigInt(end) + 1n).toString();
    await waitFor(
      async () => (await committedOffset(groupId)) === expected,
      `offset ${expected} committed`,
    );
    await consumer.stop();
    expect(calls).toBe(2); // failed once, redelivered, then handled
  }, 90_000);
});
