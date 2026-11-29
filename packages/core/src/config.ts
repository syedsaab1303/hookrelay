import { z } from 'zod';

/**
 * Configuration is read from environment variables in exactly one place.
 * Each process (api, worker, ...) extends `baseConfigSchema` with what it needs and calls
 * `loadConfig` once at startup. Invalid config fails fast with a readable message.
 */

export const portSchema = z.coerce.number().int().min(1).max(65535);

/** Port of a metrics server. 0 = any free port (tests that start several processes use it). */
export const metricsPortSchema = z.coerce.number().int().min(0).max(65535);

export const logLevelSchema = z
  .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
  .default('info');

/** Comma-separated list, e.g. "kafka1:9092,kafka2:9092". May be empty. */
export const csvListSchema = z.string().transform((value) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0),
);

/** Comma-separated list with at least one item. */
const csvSchema = csvListSchema.pipe(z.array(z.string()).min(1));

/**
 * A 32-byte key given as base64 (for AES-256). Generate one with `pnpm init:env`, or:
 *   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 */
export const encryptionKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'must be base64')
  .transform((value) => Buffer.from(value, 'base64'))
  .refine((key) => key.length === 32, 'must decode to exactly 32 bytes (run `pnpm init:env`)');

/** Variables shared by every HookRelay process. */
export const baseConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: logLevelSchema,
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  KAFKA_BROKERS: csvSchema,
  KAFKA_CLIENT_ID: z.string().min(1).default('hookrelay'),
  /** Prefix for every Redis key. Empty normally; tests use their own so they never touch dev data. */
  REDIS_KEY_PREFIX: z.string().max(100).default(''),
  /**
   * Interface for the Prometheus metrics server (BUILD_SPEC 9: its own port, not the public API).
   * 127.0.0.1 is enough for Prometheus in Docker Desktop (host.docker.internal); 0.0.0.0 in a container.
   */
  METRICS_HOST: z.string().min(1).default('127.0.0.1'),
});

export type BaseConfig = z.infer<typeof baseConfigSchema>;

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/**
 * Validates `env` against `schema` and returns typed, frozen config.
 *
 * Empty strings are treated as "not set", so `LOG_LEVEL=` in a .env file falls back to the default.
 * Error messages name the variable and the problem but never echo the value (it may be a secret).
 */
export function loadConfig<S extends z.ZodType>(
  schema: S,
  env: NodeJS.ProcessEnv = process.env,
): Readonly<z.infer<S>> {
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const result = schema.safeParse(present);
  if (!result.success) {
    const lines = result.error.issues.map((issue) => {
      const key = issue.path.join('.') || '(root)';
      return `  - ${key}: ${issue.message}`;
    });
    throw new ConfigError(`Invalid configuration:\n${lines.join('\n')}`);
  }
  return Object.freeze(result.data);
}
