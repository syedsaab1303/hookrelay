import { createLogger, loadConfig, logLevelSchema, portSchema } from '@hookrelay/core';
import { z } from 'zod';
import { buildReceiver } from './app';

/** The receiver plays a customer's server, so it does not need HookRelay's database or Kafka. */
const receiverConfigSchema = z.object({
  LOG_LEVEL: logLevelSchema,
  RECEIVER_HOST: z.string().min(1).default('127.0.0.1'),
  RECEIVER_PORT: portSchema.default(4000),
});

async function main(): Promise<void> {
  const config = loadConfig(receiverConfigSchema);
  const logger = createLogger({ service: 'mock-receiver', level: config.LOG_LEVEL });
  const app = buildReceiver({ logger });

  const onSignal = (signal: NodeJS.Signals) => {
    logger.info({ signal }, 'shutting down');
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  await app.listen({ host: config.RECEIVER_HOST, port: config.RECEIVER_PORT });
}

main().catch((err: unknown) => {
  process.stderr.write(
    `mock-receiver failed to start: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
