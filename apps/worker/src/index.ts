import { createKafka, createLogger, createPool, createProducer, loadConfig } from '@hookrelay/core';
import { workerConfigSchema } from './config';
import { startDeliveryConsumer } from './delivery-consumer';
import { createDeliveryAgent } from './http-client';
import { startOutboxRelay } from './outbox-relay';
import { processDeliveryMessage } from './process-message';

/**
 * Worker process. M2 runs two loops:
 * - outbox relay: outbox table -> Kafka `deliveries.v1`
 * - delivery consumer: Kafka `deliveries.v1` -> claim -> sign -> POST -> record
 * Retry scheduler and reconciler join in M3. Any number of workers can run side by side.
 */
async function main(): Promise<void> {
  const config = loadConfig(workerConfigSchema);
  const logger = createLogger({ service: 'worker', level: config.LOG_LEVEL }).child({
    worker_id: config.WORKER_ID,
  });

  const pool = createPool(config.DATABASE_URL, {
    applicationName: 'hookrelay-worker',
    onError: (err) => logger.error({ err }, 'postgres pool error'),
  });
  const kafka = createKafka({
    brokers: config.KAFKA_BROKERS,
    clientId: `${config.KAFKA_CLIENT_ID}-worker`,
    logger,
  });
  const producer = createProducer(kafka);
  await producer.connect();
  const agent = createDeliveryAgent({ connectTimeoutMs: config.DELIVERY_CONNECT_TIMEOUT_MS });

  const relay = startOutboxRelay({
    pool,
    producer,
    logger,
    pollMs: config.OUTBOX_POLL_MS,
    batchSize: config.OUTBOX_BATCH_SIZE,
  });
  const consumer = await startDeliveryConsumer({
    kafka,
    producer,
    logger,
    groupId: config.KAFKA_CONSUMER_GROUP,
    sessionTimeoutMs: config.KAFKA_SESSION_TIMEOUT_MS,
    concurrency: config.CONSUMER_CONCURRENCY,
    handle: (message) =>
      processDeliveryMessage(
        {
          pool,
          agent,
          workerId: config.WORKER_ID,
          leaseMs: config.LEASE_MS,
          secretKey: config.SECRET_ENC_KEY,
          maxResponseBytes: config.DELIVERY_MAX_RESPONSE_BYTES,
        },
        message,
      ),
  });
  logger.info('worker started: outbox relay + delivery consumer');

  let closing = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (closing) process.exit(1);
    closing = true;
    logger.info({ signal }, 'shutting down');
    // Order matters: finish the in-flight relay batch, stop consuming (lets the current message
    // finish), then close clients.
    relay
      .stop()
      .then(() => consumer.stop())
      .then(() => producer.disconnect())
      .then(() => agent.close())
      .then(() => pool.end())
      .then(
        () => process.exit(0),
        (err: unknown) => {
          logger.error({ err }, 'error during shutdown');
          process.exit(1);
        },
      );
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

main().catch((err: unknown) => {
  process.stderr.write(
    `worker failed to start: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
