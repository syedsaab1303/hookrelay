import {
  createKafka,
  createLogger,
  createPool,
  createRedis,
  loadConfig,
  type Logger,
} from '@hookrelay/core';
import { buildApp } from './app';
import { apiConfigSchema } from './config';
import { kafkaCheck, postgresCheck, redisCheck } from './readiness';

/**
 * Composition root: the only place that reads config and creates real clients.
 * Everything else receives its dependencies as arguments, which keeps it testable.
 */
async function main(): Promise<void> {
  const config = loadConfig(apiConfigSchema);
  const logger = createLogger({ service: 'api', level: config.LOG_LEVEL });

  const pool = createPool(config.DATABASE_URL, {
    applicationName: 'hookrelay-api',
    onError: (err) => logger.error({ err }, 'postgres pool error'),
  });
  const redis = createRedis(config.REDIS_URL, {
    keyPrefix: config.REDIS_KEY_PREFIX,
    onError: (err) => logger.warn({ err }, 'redis connection error'),
  });
  const kafkaAdmin = createKafka({
    brokers: config.KAFKA_BROKERS,
    clientId: `${config.KAFKA_CLIENT_ID}-api`,
    logger,
  }).admin();

  const app = buildApp({
    logger,
    pool,
    redis,
    endpointSecurity: {
      secretKey: config.SECRET_ENC_KEY,
      devAllowHosts: config.SSRF_DEV_ALLOW_HOSTS,
    },
    readinessTimeoutMs: config.READINESS_TIMEOUT_MS,
    readinessChecks: [
      postgresCheck(pool),
      redisCheck(redis),
      kafkaCheck(kafkaAdmin, config.READINESS_TIMEOUT_MS),
    ],
  });

  registerShutdown(logger, async () => {
    await app.close(); // stop accepting requests, finish in-flight ones
    await Promise.allSettled([pool.end(), redis.quit(), kafkaAdmin.disconnect()]);
  });

  await app.listen({ host: config.API_HOST, port: config.API_PORT });
}

/** Graceful shutdown on Ctrl+C (SIGINT) or `docker stop` (SIGTERM). A second signal forces exit. */
function registerShutdown(logger: Logger, close: () => Promise<void>): void {
  let closing = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (closing) process.exit(1);
    closing = true;
    logger.info({ signal }, 'shutting down');
    close()
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        logger.error({ err }, 'error during shutdown');
        process.exit(1);
      });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

main().catch((err: unknown) => {
  // The logger may not exist yet (for example, invalid config), so write to stderr directly.
  process.stderr.write(
    `api failed to start: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
