import { createLogger, loadConfig } from '@hookrelay/core';
import { workerConfigSchema } from './config';

/**
 * M0 placeholder. The real loops arrive in later milestones:
 * outbox relay (M1), Kafka delivery consumer (M2), retry scheduler and reconciler (M3).
 */
function main(): void {
  const config = loadConfig(workerConfigSchema);
  const logger = createLogger({ service: 'worker', level: config.LOG_LEVEL });

  logger.info(
    { worker_id: config.WORKER_ID },
    'worker started (no loops yet: they arrive in M1-M3)',
  );

  // A timer keeps the process alive until a shutdown signal arrives.
  const heartbeat = setInterval(() => logger.debug('worker idle'), 60_000);

  const onSignal = (signal: NodeJS.Signals) => {
    logger.info({ signal }, 'shutting down');
    clearInterval(heartbeat);
    process.exit(0);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

try {
  main();
} catch (err) {
  process.stderr.write(
    `worker failed to start: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
}
