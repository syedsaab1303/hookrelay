import { hostname } from 'node:os';
import { baseConfigSchema, encryptionKeySchema } from '@hookrelay/core';
import { z } from 'zod';

const ms = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

export const workerConfigSchema = baseConfigSchema.extend({
  /**
   * Identifies this worker instance. Written to `deliveries.lease_owner` when it claims a delivery,
   * so it must be unique per running process.
   */
  WORKER_ID: z
    .string()
    .min(1)
    .default(() => `${hostname()}-${process.pid}`),
  /** Decrypts endpoint signing secrets (same key as the API's). */
  SECRET_ENC_KEY: encryptionKeySchema,

  /** All workers share one consumer group, so Kafka splits the partitions between them. */
  KAFKA_CONSUMER_GROUP: z.string().min(1).default('hookrelay-worker'),
  /**
   * How long the group waits for a silent (crashed) member before giving its partitions to another
   * worker. Lower = faster takeover after a crash, but more false alarms under load.
   */
  KAFKA_SESSION_TIMEOUT_MS: ms(6_000, 300_000).default(30_000),
  /** Partitions this worker processes in parallel (one message at a time per partition). */
  CONSUMER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(6),

  /**
   * How long a claimed delivery belongs to this worker (BUILD_SPEC 5.3). Longer than any HTTP timeout
   * (max 30 s), so a healthy worker never loses its own lease; the worker also caps each HTTP call
   * at LEASE_MS - 1 s. Tests use a short lease on purpose.
   */
  LEASE_MS: ms(2_000, 600_000).default(60_000),
  /** TCP/TLS connect timeout for deliveries. The total timeout comes from the endpoint (timeout_ms). */
  DELIVERY_CONNECT_TIMEOUT_MS: ms(100, 30_000).default(5_000),
  /** We read at most this much of a response body, then stop downloading. */
  DELIVERY_MAX_RESPONSE_BYTES: z.coerce.number().int().min(1_024).max(1_048_576).default(16_384),

  /** How often the outbox relay looks for new rows when the outbox is empty. */
  OUTBOX_POLL_MS: ms(50, 10_000).default(500),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
});

export type WorkerConfig = z.infer<typeof workerConfigSchema>;
