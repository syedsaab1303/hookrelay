import { baseConfigSchema, portSchema } from '@hookrelay/core';
import { z } from 'zod';

export const apiConfigSchema = baseConfigSchema.extend({
  API_HOST: z.string().min(1).default('127.0.0.1'),
  API_PORT: portSchema.default(3000),
  /** How long /readyz waits for each dependency before calling it down. */
  READINESS_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(2_000),
});

export type ApiConfig = z.infer<typeof apiConfigSchema>;
