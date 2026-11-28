import { hostname } from 'node:os';
import { baseConfigSchema } from '@hookrelay/core';
import { z } from 'zod';

export const workerConfigSchema = baseConfigSchema.extend({
  /**
   * Identifies this worker instance. From M2 it is written to `deliveries.lease_owner`,
   * so it must be unique per running process.
   */
  WORKER_ID: z
    .string()
    .min(1)
    .default(() => `${hostname()}-${process.pid}`),
  /** All workers share one consumer group, so Kafka splits the partitions between them. */
  KAFKA_CONSUMER_GROUP: z.string().min(1).default('hookrelay-worker'),
  /** How often the outbox relay looks for new rows when the outbox is empty. */
  OUTBOX_POLL_MS: z.coerce.number().int().min(50).max(10_000).default(500),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
});

export type WorkerConfig = z.infer<typeof workerConfigSchema>;
