import { createKafka, createLogger, createPool, createProducer, loadConfig } from '@hookrelay/core';
import { workerConfigSchema } from './config';
import { startLoggingConsumer } from './logging-consumer';
import { startOutboxRelay } from './outbox-relay';

/**
 * Worker process. M1 runs two loops:
 * - outbox relay: outbox table -> Kafka `deliveries.v1`
 * - temporary logging consumer: reads `deliveries.v1` and logs (real delivery in M2)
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

  const relay = startOutboxRelay({
    pool,
    producer,
    logger,
    pollMs: config.OUTBOX_POLL_MS,
    batchSize: config.OUTBOX_BATCH_SIZE,
  });
  const consumer = await startLoggingConsumer({
    kafka,
    logger,
    groupId: config.KAFKA_CONSUMER_GROUP,
  });
  logger.info('worker started: outbox relay + logging consumer');

  let closing = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (closing) process.exit(1);
    closing = true;
    logger.info({ signal }, 'shutting down');
    // Order matters: finish the in-flight relay batch, then stop consuming, then close clients.
    relay
      .stop()
      .then(() => consumer.stop())
      .then(() => producer.disconnect())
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
