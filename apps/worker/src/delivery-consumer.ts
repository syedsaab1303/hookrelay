import {
  parseDeliveryMessage,
  TOPICS,
  type DeliveryMessage,
  type Kafka,
  type KafkaProducer,
  type Logger,
} from '@hookrelay/core';
import type { ProcessResult } from './process-message';

/**
 * The worker's Kafka consumer on `deliveries.v1` (BUILD_SPEC 5.2 steps 1 and 9).
 *
 * At-least-once: auto-commit is OFF. The offset of a message is committed only after it was handled
 * and the result is durable in PostgreSQL. If the worker dies before that, the message is read again
 * (by this worker after a restart, or by another member of the group) and handled again; the lease and
 * the status checks make that second time harmless.
 *
 * - Invalid message (step 1): copied to `deliveries.dlq.v1` with an `x-error` header, then committed,
 *   so one bad message cannot block its partition.
 * - Unexpected error (database down, a bug): NOT committed. We wait a moment and rethrow; the client
 *   then seeks back and redelivers the same message, so nothing is skipped.
 */

export interface DeliveryConsumerOptions {
  kafka: Kafka;
  /** Used for the dead-letter topic. */
  producer: KafkaProducer;
  logger: Logger;
  groupId: string;
  sessionTimeoutMs: number;
  /** Partitions handled in parallel. Messages of one partition are always handled one by one. */
  concurrency: number;
  handle: (message: DeliveryMessage) => Promise<ProcessResult>;
  /** Tests use a private topic. Default `deliveries.v1`. */
  topic?: string;
  dlqTopic?: string;
  /** Pause before a failed message is redelivered. */
  errorBackoffMs?: number;
}

export interface DeliveryConsumer {
  stop(): Promise<void>;
}

export async function startDeliveryConsumer(
  options: DeliveryConsumerOptions,
): Promise<DeliveryConsumer> {
  const logger = options.logger.child({ loop: 'delivery-consumer' });
  const topic = options.topic ?? TOPICS.deliveries;
  const dlqTopic = options.dlqTopic ?? TOPICS.deliveriesDlq;
  const errorBackoffMs = options.errorBackoffMs ?? 1_000;

  const consumer = options.kafka.consumer({
    kafkaJS: {
      groupId: options.groupId,
      fromBeginning: true, // a brand-new group starts at the oldest message, not "from now on"
      autoCommit: false,
      sessionTimeout: options.sessionTimeoutMs,
    },
  });
  await consumer.connect();
  await consumer.subscribe({ topics: [topic] });

  await consumer.run({
    partitionsConsumedConcurrently: options.concurrency,
    eachMessage: async ({ topic: from, partition, message }) => {
      const where = { partition, offset: message.offset };
      const parsed = parseDeliveryMessage(message.value);

      if (!parsed.ok) {
        await options.producer.send({
          topic: dlqTopic,
          messages: [
            {
              key: message.key,
              value: message.value ?? Buffer.alloc(0),
              headers: {
                'x-error': parsed.error,
                'x-source-topic': from,
                'x-source-partition': String(partition),
                'x-source-offset': message.offset,
              },
            },
          ],
        });
        logger.warn({ ...where, error: parsed.error }, 'invalid delivery message moved to the DLQ');
      } else {
        const ids = { delivery_id: parsed.message.delivery_id, reason: parsed.message.reason };
        try {
          logResult(logger, { ...where, ...ids }, await options.handle(parsed.message));
        } catch (err) {
          logger.error(
            { ...where, ...ids, err },
            'delivery failed unexpectedly; will be redelivered',
          );
          await sleep(errorBackoffMs);
          throw err; // not committed: the client seeks back to this message
        }
      }

      // Step 9: only now. The committed offset is "the next message this group should read".
      await consumer.commitOffsets([
        { topic: from, partition, offset: (BigInt(message.offset) + 1n).toString() },
      ]);
    },
  });

  return { stop: () => consumer.disconnect() };
}

function logResult(logger: Logger, fields: Record<string, unknown>, result: ProcessResult): void {
  switch (result.kind) {
    case 'attempted':
      logger.info(
        {
          ...fields,
          event_id: result.eventId,
          attempt: result.attemptNo,
          outcome: result.outcome,
          status_code: result.statusCode,
          latency_ms: result.latencyMs,
          status: result.status,
          lease_lost: result.leaseLost,
        },
        result.leaseLost
          ? 'attempt finished after our lease was lost'
          : 'delivery attempt finished',
      );
      return;
    case 'parked':
      logger.info(fields, 'endpoint paused: delivery parked');
      return;
    case 'deferred': {
      const deferred = {
        ...fields,
        defer: result.reason,
        until: new Date(result.untilMs).toISOString(),
      };
      if (result.reason === 'secret_unavailable') {
        // Needs a human: the endpoint has no active secret, or SECRET_ENC_KEY is not the one it was
        // encrypted with. Deferred (not blocked, not lost) until that is fixed.
        logger.error(deferred, 'endpoint has no usable signing secret: delivery deferred');
      } else {
        logger.info(deferred, 'delivery deferred (no attempt used)');
      }
      return;
    }
    case 'skipped':
      logger.debug({ ...fields, skip: result.reason }, 'message skipped (duplicate or stale)');
      return;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
