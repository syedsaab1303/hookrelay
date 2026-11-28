import type { Redis, TenantScope } from '@hookrelay/core';
import type { AttemptRow } from './deliveries';
import { breakerStates } from './endpoints';

/**
 * GET /v1/stats: the numbers behind the dashboard's Overview screen, for the caller's tenant only.
 * Every query is tenant-scoped ($1). Windows use the database clock (`now()`), never the API's.
 */

const STATUSES = ['pending', 'in_flight', 'retrying', 'delivered', 'dead', 'parked'] as const;
type Status = (typeof STATUSES)[number];

/** Breaker states are read from Redis for at most this many endpoints (a bounded call). */
const MAX_ENDPOINTS_FOR_BREAKERS = 1000;

export interface TenantStats {
  events_24h: number;
  deliveries: Record<Status, number>;
  attempts_24h: {
    finished: number;
    succeeded: number;
    failed: number;
    success_rate: number | null;
  };
  latency_ms_24h: { p50: number | null; p95: number | null; p99: number | null };
  breakers: Record<'closed' | 'open' | 'half_open' | 'unknown', number>;
  per_minute: { minute: Date; succeeded: number; failed: number }[];
  latest_failures: {
    delivery_id: string;
    endpoint_id: string;
    attempt_no: number;
    outcome: AttemptRow['outcome'];
    status_code: number | null;
    error_class: string | null;
    started_at: Date;
  }[];
}

export async function tenantStats(scope: TenantScope, redis: Redis): Promise<TenantStats> {
  // Independent reads, so they run in parallel (each on its own pooled connection).
  const [events, byStatus, attempts, perMinute, failures, endpointIds] = await Promise.all([
    scope.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM events
        WHERE tenant_id = $1 AND created_at > now() - interval '24 hours'`,
    ),
    scope.query<{ status: Status; n: number }>(
      `SELECT status, count(*)::int AS n FROM deliveries WHERE tenant_id = $1 GROUP BY status`,
    ),
    // percentile_cont interpolates between neighbours (the same definition as most dashboards).
    scope.query<{ finished: number; succeeded: number; pct: (number | null)[] | null }>(
      `SELECT count(*)::int AS finished,
              count(*) FILTER (WHERE outcome = 'success')::int AS succeeded,
              percentile_cont(ARRAY[0.5, 0.95, 0.99]) WITHIN GROUP (ORDER BY latency_ms) AS pct
         FROM delivery_attempts
        WHERE tenant_id = $1 AND started_at > now() - interval '24 hours'
          AND outcome <> 'in_flight'`,
    ),
    // 60 one-minute buckets ending with the current minute. generate_series makes empty minutes
    // appear as zeros, so the chart has no gaps.
    scope.query<{ minute: Date; succeeded: number; failed: number }>(
      `SELECT m.minute,
              count(a.id) FILTER (WHERE a.outcome = 'success')::int AS succeeded,
              count(a.id) FILTER (WHERE a.outcome NOT IN ('success', 'in_flight'))::int AS failed
         FROM generate_series(date_trunc('minute', now()) - interval '59 minutes',
                              date_trunc('minute', now()), interval '1 minute') AS m(minute)
         LEFT JOIN delivery_attempts a
           ON a.tenant_id = $1 AND a.started_at >= m.minute
          AND a.started_at < m.minute + interval '1 minute'
        GROUP BY m.minute
        ORDER BY m.minute`,
    ),
    scope.query<TenantStats['latest_failures'][number]>(
      `SELECT a.delivery_id, d.endpoint_id, a.attempt_no, a.outcome, a.status_code, a.error_class,
              a.started_at
         FROM delivery_attempts a
         JOIN deliveries d ON d.id = a.delivery_id AND d.tenant_id = $1
        WHERE a.tenant_id = $1 AND a.started_at > now() - interval '24 hours'
          AND a.outcome NOT IN ('success', 'in_flight')
        ORDER BY a.started_at DESC, a.attempt_no DESC
        LIMIT 10`,
    ),
    scope.query<{ id: string }>(`SELECT id FROM endpoints WHERE tenant_id = $1 LIMIT $2`, [
      MAX_ENDPOINTS_FOR_BREAKERS,
    ]),
  ]);

  const deliveries = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
  for (const row of byStatus) deliveries[row.status] = row.n;

  const breakers: TenantStats['breakers'] = { closed: 0, open: 0, half_open: 0, unknown: 0 };
  const states = await breakerStates(
    redis,
    endpointIds.map((row) => row.id),
  );
  for (const state of states.values()) breakers[state] += 1;

  const finished = attempts[0]?.finished ?? 0;
  const succeeded = attempts[0]?.succeeded ?? 0;
  const pct = attempts[0]?.pct ?? [null, null, null];
  const ms = (value: number | null | undefined) => (value == null ? null : Math.round(value));

  return {
    events_24h: events[0]?.n ?? 0,
    deliveries,
    attempts_24h: {
      finished,
      succeeded,
      failed: finished - succeeded,
      success_rate: finished === 0 ? null : succeeded / finished,
    },
    latency_ms_24h: { p50: ms(pct[0]), p95: ms(pct[1]), p99: ms(pct[2]) },
    breakers,
    per_minute: perMinute,
    latest_failures: failures,
  };
}
