import {
  createKafka,
  createLogger,
  createPool,
  createProducer,
  createRedis,
  loadConfig,
} from '@hookrelay/core';
import { breakerConfigOf, retryPolicyOf, workerConfigSchema } from './config';
import { startDeliveryConsumer } from './delivery-consumer';
import { createDeliveryAgent } from './http-client';
import { startOutboxRelay } from './outbox-relay';
import { processDeliveryMessage } from './process-message';
import { startReconciler } from './reconciler';
import { startRetryScheduler } from './retry-scheduler';

/**
 * Worker process. Four loops, all safe to run in any number of workers at once:
 * - outbox relay:      outbox table -> Kafka `deliveries.v1` (and the DLQ topic)
 * - delivery consumer: Kafka -> breaker / rate limit -> claim -> SSRF check -> sign -> POST -> record
 * - retry scheduler:   due retries in the Redis sorted set -> outbox (atomic Lua pop)
 * - reconciler:        rebuilds lost work from PostgreSQL (expired leases, lost messages, parked rows)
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
  const redis = createRedis(config.REDIS_URL, {
    keyPrefix: config.REDIS_KEY_PREFIX,
    onError: (err) => logger.warn({ err }, 'redis connection error'),
  });
  const kafka = createKafka({
    brokers: config.KAFKA_BROKERS,
    clientId: `${config.KAFKA_CLIENT_ID}-worker`,
    logger,
  });
  const producer = createProducer(kafka);
  await producer.connect();

  const ssrf = { devAllowHosts: config.SSRF_DEV_ALLOW_HOSTS };
  const agent = createDeliveryAgent({ connectTimeoutMs: config.DELIVERY_CONNECT_TIMEOUT_MS, ssrf });
  const retryPolicy = retryPolicyOf(config);

  const relay = startOutboxRelay({
    pool,
    producer,
    logger,
    pollMs: config.OUTBOX_POLL_MS,
    batchSize: config.OUTBOX_BATCH_SIZE,
  });
  const scheduler = startRetryScheduler({
    pool,
    redis,
    logger,
    pollMs: config.SCHEDULER_POLL_MS,
    batchSize: config.SCHEDULER_BATCH_SIZE,
  });
  const reconciler = startReconciler({
    pool,
    redis,
    logger,
    policy: retryPolicy,
    intervalMs: config.RECONCILER_INTERVAL_MS,
    batchSize: config.RECONCILER_BATCH_SIZE,
    retryGraceMs: config.RECONCILE_RETRY_GRACE_MS,
    pendingGraceMs: config.RECONCILE_PENDING_GRACE_MS,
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
          redis,
          agent,
          logger,
          workerId: config.WORKER_ID,
          leaseMs: config.LEASE_MS,
          secretKey: config.SECRET_ENC_KEY,
          maxResponseBytes: config.DELIVERY_MAX_RESPONSE_BYTES,
          retryPolicy,
          breaker: breakerConfigOf(config),
          ssrf,
        },
        message,
      ),
  });
  logger.info('worker started: outbox relay, delivery consumer, retry scheduler, reconciler');

  let closing = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (closing) process.exit(1);
    closing = true;
    logger.info({ signal }, 'shutting down');
    // Order matters: stop producing new work, let the in-flight message finish, then close clients.
    Promise.all([relay.stop(), scheduler.stop(), reconciler.stop()])
      .then(() => consumer.stop())
      .then(() => producer.disconnect())
      .then(() => agent.close())
      .then(() => Promise.allSettled([pool.end(), redis.quit()]))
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
