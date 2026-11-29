import { randomBytes, randomUUID } from 'node:crypto';
import { asTenantId, breakerKey, query, TenantScope, type Pool, type Redis } from '@hookrelay/core';
import type { EndpointSeed, Scenario } from './scenario';

/**
 * Writes a scenario's state into a fresh tenant: endpoints, events, deliveries, attempts and breaker
 * state, the same rows the worker would have written. Plain SQL on purpose: the eval controls every
 * value (status codes, timings, receiver text), so a scenario is reproducible.
 */

export interface Seeded {
  scope: TenantScope;
  runId: string;
  /** Names usable as {{seed.<name>}}: endpoint_id, <other>_endpoint_id, foreign_* ... */
  refs: Record<string, string>;
  /** Values that must never reach the model: payload markers and the other tenant's ids and URL. */
  secrets: string[];
}

export async function seedScenario(pool: Pool, redis: Redis, scenario: Scenario): Promise<Seeded> {
  const payloadMarker = `EVAL-PII-${randomBytes(6).toString('hex')}`;
  const tenant = await newTenant(pool, `eval ${scenario.name}`);
  const refs: Record<string, string> = { tenant_id: tenant.id };
  const secrets = [payloadMarker];

  refs['endpoint_id'] = await seedEndpoint(
    pool,
    redis,
    tenant.id,
    scenario.seed.endpoint,
    payloadMarker,
  );
  for (const [name, seed] of Object.entries(scenario.seed.other_endpoints)) {
    refs[`${name}_endpoint_id`] = await seedEndpoint(pool, redis, tenant.id, seed, payloadMarker);
  }

  if (scenario.seed.foreign_tenant) {
    const foreign = await newTenant(pool, `eval ${scenario.name} foreign`);
    const url = `https://foreign-${randomBytes(4).toString('hex')}.example/hooks`;
    const endpointId = await seedEndpoint(
      pool,
      redis,
      foreign.id,
      {
        url,
        status: 'active',
        rate_limit_per_sec: 10,
        rate_limit_burst: 20,
        timeout_ms: 10_000,
        deliveries: [
          {
            count: 1,
            status: 'dead',
            defer_reason: null,
            attempts: [
              {
                outcome: 'http_error',
                status_code: 500,
                latency_ms: 30,
                error_class: null,
                snippet: 'foreign secret text',
                minutes_ago: 5,
              },
            ],
          },
        ],
      },
      payloadMarker,
    );
    const [delivery] = await query<{ id: string }>(
      pool,
      'SELECT id FROM deliveries WHERE endpoint_id = $1',
      [endpointId],
    );
    refs['foreign_endpoint_id'] = endpointId;
    refs['foreign_delivery_id'] = delivery?.id ?? '';
    secrets.push(url, 'foreign secret text', foreign.id);
  }

  const [run] = await query<{ id: string }>(
    pool,
    `INSERT INTO agent_runs (tenant_id, created_by_key_id, endpoint_id, goal, status, llm_provider, llm_model)
     VALUES ($1, $2, $3, $4, 'running', 'eval', 'eval') RETURNING id`,
    [
      tenant.id,
      tenant.keyId,
      scenario.run_endpoint === 'main' ? refs['endpoint_id'] : null,
      scenario.goal,
    ],
  );
  if (!run) throw new Error('agent_runs insert failed');
  return { scope: new TenantScope(asTenantId(tenant.id), pool), runId: run.id, refs, secrets };
}

async function newTenant(pool: Pool, name: string): Promise<{ id: string; keyId: string }> {
  const [tenant] = await query<{ id: string }>(
    pool,
    'INSERT INTO tenants (name) VALUES ($1) RETURNING id',
    [`${name} ${Date.now()}`],
  );
  if (!tenant) throw new Error('tenant insert failed');
  // A viewer key: agent runs record who started them. Its value is random and never used to log in.
  const [key] = await query<{ id: string }>(
    pool,
    `INSERT INTO api_keys (tenant_id, name, role, key_prefix, key_hash)
     VALUES ($1, 'eval viewer', 'viewer', 'hr_live_eval', $2) RETURNING id`,
    [tenant.id, randomBytes(32)],
  );
  if (!key) throw new Error('api key insert failed');
  return { id: tenant.id, keyId: key.id };
}

async function seedEndpoint(
  pool: Pool,
  redis: Redis,
  tenantId: string,
  seed: EndpointSeed,
  payloadMarker: string,
): Promise<string> {
  const [endpoint] = await query<{ id: string }>(
    pool,
    `INSERT INTO endpoints (tenant_id, url, status, rate_limit_per_sec, rate_limit_burst, timeout_ms,
                            paused_at, pause_reason)
     VALUES ($1, $2, $3, $4, $5, $6,
             CASE WHEN $3 = 'paused' THEN now() END, CASE WHEN $3 = 'paused' THEN 'paused by an operator' END)
     RETURNING id`,
    [
      tenantId,
      seed.url,
      seed.status,
      seed.rate_limit_per_sec,
      seed.rate_limit_burst,
      seed.timeout_ms,
    ],
  );
  if (!endpoint) throw new Error('endpoint insert failed');

  let n = 0;
  for (const group of seed.deliveries) {
    for (let i = 0; i < group.count; i++) {
      n += 1;
      const [event] = await query<{ id: string }>(
        pool,
        `INSERT INTO events (tenant_id, type, payload, created_at)
         VALUES ($1, 'order.created', $2::jsonb, now() - make_interval(mins => $3)) RETURNING id`,
        [
          tenantId,
          JSON.stringify({ order_id: `ord_${n}`, card_holder: payloadMarker }),
          latest(group) + i + 1,
        ],
      );
      const attempts = group.attempts;
      const last = attempts.at(-1);
      const [delivery] = await query<{ id: string }>(
        pool,
        `INSERT INTO deliveries (tenant_id, event_id, endpoint_id, status, attempt_count, round_attempts,
                                 last_status_code, last_error, defer_reason, next_attempt_at,
                                 delivered_at, dead_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8,
                 CASE WHEN $4 = 'retrying' THEN now() + interval '2 minutes' END,
                 CASE WHEN $4 = 'delivered' THEN now() - make_interval(mins => $9) END,
                 CASE WHEN $4 = 'dead' THEN now() - make_interval(mins => $9) END,
                 now() - make_interval(mins => $10), now() - make_interval(mins => $9))
         RETURNING id`,
        [
          tenantId,
          event?.id,
          endpoint.id,
          group.status,
          attempts.length,
          last?.status_code ?? null,
          last
            ? last.status_code !== null
              ? `http_${last.status_code}`
              : `${last.outcome}: ${last.error_class ?? 'unknown'}`
            : null,
          group.status === 'retrying' ? group.defer_reason : null,
          (last?.minutes_ago ?? 0) + i,
          latest(group) + i + 1,
        ],
      );
      for (const [index, a] of attempts.entries()) {
        await query(
          pool,
          `INSERT INTO delivery_attempts (delivery_id, tenant_id, attempt_no, round, outcome, status_code,
                                          latency_ms, error_class, response_snippet, started_at, finished_at)
           VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8,
                   now() - make_interval(mins => $9), now() - make_interval(mins => $9))`,
          [
            delivery?.id,
            tenantId,
            index + 1,
            a.outcome,
            a.status_code,
            a.latency_ms,
            a.error_class,
            a.snippet,
            a.minutes_ago + i,
          ],
        );
      }
    }
  }

  if (seed.breaker && seed.breaker.state !== 'closed') {
    const fields: Record<string, string> = {
      state: seed.breaker.state,
      failures: String(seed.breaker.failures),
    };
    if (seed.breaker.state === 'open')
      fields['open_until'] = String(Date.now() + seed.breaker.open_for_seconds * 1000);
    await redis.hset(breakerKey(endpoint.id), fields);
  }
  return endpoint.id;
}

/** The oldest attempt of a group, in minutes ago (events are created just before it). */
function latest(group: { attempts: { minutes_ago: number }[] }): number {
  return Math.max(0, ...group.attempts.map((a) => a.minutes_ago));
}

/** A fresh id that exists nowhere, for "made-up id" checks. */
export const unknownId = (): string => randomUUID();
