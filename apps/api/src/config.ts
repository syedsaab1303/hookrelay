import {
  baseConfigSchema,
  csvListSchema,
  encryptionKeySchema,
  metricsPortSchema,
  portSchema,
} from '@hookrelay/core';
import { z } from 'zod';

export const apiConfigSchema = baseConfigSchema.extend({
  API_HOST: z.string().min(1).default('127.0.0.1'),
  API_PORT: portSchema.default(3000),
  /** GET /metrics for Prometheus. Its own name (not METRICS_PORT): api and worker share one .env in dev. */
  API_METRICS_PORT: metricsPortSchema.default(9464),
  /** How long /readyz waits for each dependency before calling it down. */
  READINESS_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(2_000),
  /** Encrypts endpoint signing secrets at rest (AES-256-GCM). */
  SECRET_ENC_KEY: encryptionKeySchema,
  /** Hosts allowed to use plain http and any port. Development only: empty by default. */
  SSRF_DEV_ALLOW_HOSTS: csvListSchema.default([]),

  // AI debugging agent (BUILD_SPEC 7). No key = the agent endpoints answer 503 "LLM not configured".
  /** Anthropic API key. Empty = agent off. */
  LLM_API_KEY: z.string().trim().default(''),
  /** Required with a key (index.ts checks); never hardcoded in code (BUILD_SPEC 7.5: start small). */
  LLM_MODEL: z.string().trim().default(''),
  /** Provider reasoning effort; empty = the model's default. */
  LLM_EFFORT: z.enum(['', 'low', 'medium', 'high', 'xhigh', 'max']).default(''),
  AGENT_MAX_STEPS: z.coerce.number().int().min(1).max(50).default(8),
  AGENT_WALL_TIME_MS: z.coerce.number().int().min(5_000).max(600_000).default(60_000),
  AGENT_TOKEN_BUDGET: z.coerce.number().int().min(1_000).max(2_000_000).default(150_000),
  AGENT_MAX_TOKENS_PER_TURN: z.coerce.number().int().min(256).max(64_000).default(8_192),
  AGENT_RUNS_PER_HOUR: z.coerce.number().int().min(1).max(1_000).default(10),
});

export type ApiConfig = z.infer<typeof apiConfigSchema>;
