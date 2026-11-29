import { hostname } from 'node:os';
import {
  baseConfigSchema,
  csvListSchema,
  encryptionKeySchema,
  metricsPortSchema,
} from '@hookrelay/core';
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
  /**
   * GET /metrics for Prometheus. A second worker on the same machine needs another port (or 0).
   * Its own name (not METRICS_PORT): api and worker share one .env in dev.
   */
  WORKER_METRICS_PORT: metricsPortSchema.default(9465),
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

  /** Hosts that may use http, any port and private addresses. Development only: empty by default. */
  SSRF_DEV_ALLOW_HOSTS: csvListSchema.default([]),

  /**
   * Retries (BUILD_SPEC 5.4): delay = equal jitter of min(cap, base * 2^(n-1)); after MAX_ATTEMPTS
   * failures in a round the delivery is dead. Demo profile: 1000 / 20000 / 6.
   */
  RETRY_BASE_MS: ms(100, 3_600_000).default(5_000),
  RETRY_CAP_MS: ms(1_000, 86_400_000).default(3_600_000),
  RETRY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(8),
  /** How often the retry scheduler pops due retries from Redis. */
  SCHEDULER_POLL_MS: ms(50, 10_000).default(500),
  SCHEDULER_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),

  /** Reconciler (BUILD_SPEC 5.9). */
  RECONCILER_INTERVAL_MS: ms(500, 600_000).default(15_000),
  RECONCILER_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
  /** A retrying row overdue by more than this has lost its schedule entry. */
  RECONCILE_RETRY_GRACE_MS: ms(500, 3_600_000).default(30_000),
  /** A pending row older than this has lost its Kafka message. */
  RECONCILE_PENDING_GRACE_MS: ms(1_000, 3_600_000).default(120_000),

  /** Circuit breaker (BUILD_SPEC 5.8). */
  BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(100).default(5),
  BREAKER_COOLDOWN_MS: ms(100, 3_600_000).default(30_000),
  BREAKER_MAX_COOLDOWN_MS: ms(100, 86_400_000).default(600_000),

  /** How often the outbox relay looks for new rows when the outbox is empty. */
  OUTBOX_POLL_MS: ms(50, 10_000).default(500),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
});

export type WorkerConfig = z.infer<typeof workerConfigSchema>;

/** The retry policy from config. */
export function retryPolicyOf(config: WorkerConfig) {
  return {
    baseMs: config.RETRY_BASE_MS,
    capMs: config.RETRY_CAP_MS,
    maxAttempts: config.RETRY_MAX_ATTEMPTS,
  };
}

/** The breaker config; a probe may take as long as a lease. */
export function breakerConfigOf(config: WorkerConfig) {
  return {
    failureThreshold: config.BREAKER_FAILURE_THRESHOLD,
    cooldownMs: config.BREAKER_COOLDOWN_MS,
    maxCooldownMs: config.BREAKER_MAX_COOLDOWN_MS,
    probeTimeoutMs: config.LEASE_MS,
  };
}
