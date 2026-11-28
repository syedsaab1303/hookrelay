import { KafkaJS } from '@confluentinc/kafka-javascript';
import type { Logger } from './logger';

/** Topic names are versioned so a breaking message change can ship as a new topic. */
export const TOPICS = {
  deliveries: 'deliveries.v1',
  deliveriesDlq: 'deliveries.dlq.v1',
} as const;

export type Kafka = KafkaJS.Kafka;
export type KafkaAdmin = KafkaJS.Admin;
export type KafkaProducer = KafkaJS.Producer;
export type KafkaConsumer = KafkaJS.Consumer;

/**
 * Producer for the outbox relay:
 * - `acks: -1` (all): `send` resolves only after the broker has stored the message durably;
 * - `idempotent: true`: the broker drops duplicates caused by the producer's own network retries
 *   (it does not stop duplicates from our relay crashing and re-sending; consumers handle those);
 * - no auto-creating topics: a typo in a topic name is an error, not a new topic.
 */
export function createProducer(kafka: Kafka): KafkaProducer {
  return kafka.producer({
    kafkaJS: { idempotent: true, acks: -1, allowAutoTopicCreation: false },
  });
}

export interface KafkaOptions {
  brokers: string[];
  clientId: string;
  logger: Logger;
}

/**
 * Creates the Kafka client (Confluent's librdkafka-based client, used through its KafkaJS-compatible API).
 * KafkaJS-style options must sit inside the `kafkaJS` block. Producers and consumers are created from it.
 */
export function createKafka(options: KafkaOptions): Kafka {
  return new KafkaJS.Kafka({
    kafkaJS: {
      brokers: options.brokers,
      clientId: options.clientId,
      logger: toKafkaLogger(options.logger.child({ component: 'kafka' })),
      logLevel: KafkaJS.logLevel.WARN,
    },
  });
}

/** Adapts pino to the logger interface the Kafka client expects, so Kafka logs are JSON like ours. */
function toKafkaLogger(logger: Logger): KafkaJS.Logger {
  let level: KafkaJS.logLevel = KafkaJS.logLevel.WARN;
  const adapter: KafkaJS.Logger = {
    error: (message, extra) => {
      if (level >= KafkaJS.logLevel.ERROR) logger.error(extra ?? {}, message);
    },
    warn: (message, extra) => {
      if (level >= KafkaJS.logLevel.WARN) logger.warn(extra ?? {}, message);
    },
    info: (message, extra) => {
      if (level >= KafkaJS.logLevel.INFO) logger.info(extra ?? {}, message);
    },
    debug: (message, extra) => {
      if (level >= KafkaJS.logLevel.DEBUG) logger.debug(extra ?? {}, message);
    },
    namespace: (namespace) => toKafkaLogger(logger.child({ namespace })),
    setLogLevel: (next) => {
      level = next;
    },
  };
  return adapter;
}
