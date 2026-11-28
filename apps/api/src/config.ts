import { baseConfigSchema, csvListSchema, encryptionKeySchema, portSchema } from '@hookrelay/core';
import { z } from 'zod';

export const apiConfigSchema = baseConfigSchema.extend({
  API_HOST: z.string().min(1).default('127.0.0.1'),
  API_PORT: portSchema.default(3000),
  /** How long /readyz waits for each dependency before calling it down. */
  READINESS_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(2_000),
  /** Encrypts endpoint signing secrets at rest (AES-256-GCM). */
  SECRET_ENC_KEY: encryptionKeySchema,
  /** Hosts allowed to use plain http and any port. Development only: empty by default. */
  SSRF_DEV_ALLOW_HOSTS: csvListSchema.default([]),
});

export type ApiConfig = z.infer<typeof apiConfigSchema>;
