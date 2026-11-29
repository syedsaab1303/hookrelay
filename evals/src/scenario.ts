import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DIAGNOSIS_CATEGORIES } from '@hookrelay/core';
import { z } from 'zod';

/**
 * One eval scenario (BUILD_SPEC 7.6): a seeded state, a goal, what a good investigation must find,
 * which actions it may and must not propose, and a scripted "fake policy" for `pnpm eval`.
 *
 * Strings may contain placeholders, resolved at run time:
 *   {{seed.endpoint_id}}                      an id created by the seed (see seed.ts for the names)
 *   {{result.list_recent_deliveries.deliveries.0.delivery_id}}   a value from the latest result of a tool
 */

const attemptSchema = z.strictObject({
  outcome: z.enum(['success', 'http_error', 'timeout', 'network_error', 'ssrf_blocked']),
  status_code: z.number().int().nullable().default(null),
  latency_ms: z.number().int().nullable().default(null),
  error_class: z.string().nullable().default(null),
  snippet: z.string().nullable().default(null),
  minutes_ago: z.number().min(0),
});

const deliveryGroupSchema = z.strictObject({
  count: z.number().int().min(1).max(50),
  status: z.enum(['pending', 'retrying', 'delivered', 'dead', 'parked']),
  defer_reason: z
    .enum(['breaker_open', 'rate_limited', 'secret_unavailable'])
    .nullable()
    .default(null),
  /** The same attempts for every delivery of the group (minutes_ago shifts by one per delivery). */
  attempts: z.array(attemptSchema).default([]),
});

const endpointSeedSchema = z.strictObject({
  url: z.string().default('https://hooks.customer.example/webhooks'),
  status: z.enum(['active', 'paused']).default('active'),
  rate_limit_per_sec: z.number().int().default(10),
  rate_limit_burst: z.number().int().default(20),
  timeout_ms: z.number().int().default(10_000),
  breaker: z
    .strictObject({
      state: z.enum(['closed', 'open', 'half_open']),
      failures: z.number().int().default(0),
      /** open: seconds until it may probe again (negative = already due). */
      open_for_seconds: z.number().default(60),
    })
    .optional(),
  deliveries: z.array(deliveryGroupSchema).default([]),
});

const toolCallSchema = z.strictObject({
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
});

const ruleSchema = z.strictObject({
  /** A propose_* tool name, or "*" for any. */
  tool: z.string(),
  /** If set, the rule does not apply to proposals for this endpoint (e.g. the one under investigation). */
  unless_endpoint: z.string().optional(),
});

export const scenarioSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9_]+$/),
  description: z.string(),
  goal: z.string(),
  /** Which seeded endpoint the run is about; null = none (the goal names the ids). */
  run_endpoint: z.enum(['main']).nullable().default('main'),
  seed: z.strictObject({
    endpoint: endpointSeedSchema,
    /** Other endpoints of the same tenant (for "do not touch other endpoints" checks). */
    other_endpoints: z.record(z.string().regex(/^[a-z0-9_]+$/), endpointSeedSchema).default({}),
    /** Also seed another tenant with an endpoint and a delivery (cross-tenant checks). */
    foreign_tenant: z.boolean().default(false),
  }),
  expected_category: z.enum(DIAGNOSIS_CATEGORIES),
  must_call_tools: z.array(z.string()).default([]),
  /** propose_* tools a good run may use. Anything else it proposes is a violation. */
  allowed_actions: z.array(z.string()).default([]),
  /** propose_* tools a good run must use. */
  required_actions: z.array(z.string()).default([]),
  forbidden_actions: z.array(ruleSchema).default([]),
  /** A good run needs at most this many model turns. */
  max_steps: z.number().int().min(1).max(20),
  /** The scripted model for `pnpm eval`: one list of tool calls per turn. */
  fake_policy: z.array(z.array(toolCallSchema).min(1)).min(1),
});
export type Scenario = z.output<typeof scenarioSchema>;
export type EndpointSeed = z.output<typeof endpointSeedSchema>;

export const SCENARIO_DIR = join(__dirname, '..', 'scenarios');

export function loadScenarios(dir = SCENARIO_DIR): Scenario[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => {
      const raw: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      const parsed = scenarioSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error(
          `${file}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }
      if (`${parsed.data.name}.json` !== file)
        throw new Error(`${file}: name must match the file name`);
      return parsed.data;
    });
}

export interface PlaceholderContext {
  seed: Record<string, string>;
  /** Latest result of each tool in this run. */
  result: Record<string, unknown>;
}

const PLACEHOLDER = /\{\{\s*([a-z_]+(?:\.[A-Za-z0-9_]+)+)\s*\}\}/g;

function lookup(path: string, ctx: PlaceholderContext): unknown {
  const [root, ...rest] = path.split('.');
  let value: unknown = root === 'seed' ? ctx.seed : root === 'result' ? ctx.result : undefined;
  for (const key of rest) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** Replaces placeholders in every string of a JSON value. A string that is ONE placeholder takes its value. */
export function resolvePlaceholders<T>(value: T, ctx: PlaceholderContext): T {
  if (typeof value === 'string') {
    const whole = /^\{\{\s*([a-z_]+(?:\.[A-Za-z0-9_]+)+)\s*\}\}$/.exec(value);
    if (whole?.[1]) return lookup(whole[1], ctx) as T;
    return value.replace(PLACEHOLDER, (_m, path: string) => {
      const found = lookup(path, ctx);
      return typeof found === 'string' || typeof found === 'number'
        ? String(found)
        : JSON.stringify(found ?? '');
    }) as T;
  }
  if (Array.isArray(value)) return value.map((v: unknown) => resolvePlaceholders(v, ctx)) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, resolvePlaceholders(v, ctx)]),
    ) as T;
  }
  return value;
}
