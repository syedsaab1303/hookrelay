import { query, type Pool } from '@hookrelay/core';

/**
 * The numbers of one load test step (BUILD_SPEC 10.4): ingest as k6 measured it, and end-to-end
 * delivery as PostgreSQL recorded it (`delivered_at - events.created_at`, both on the database clock).
 */

export interface IngestStats {
  requests: number;
  /** Requests per second that k6 actually sent (arrival rate, open model). */
  ratePerS: number;
  /** Requests that failed: a status of 400 or more, or no answer. */
  failed: number;
  /** Iterations k6 could not start (it ran out of virtual users): offered load it did not send. */
  dropped: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  durationS: number;
  /** Answers by HTTP status ("none" = no answer within the 10 s timeout), from ingest.js's counters. */
  statuses: Record<string, number>;
}

export interface DeliveryStats {
  events: number;
  deliveries: number;
  delivered: number;
  p50S: number | null;
  p95S: number | null;
  p99S: number | null;
  maxS: number | null;
  /** Delivered rows per second, from the step's first event to its last delivery. */
  deliveredPerS: number | null;
  /** Seconds from the step's last event to its last delivery. */
  drainS: number | null;
}

export interface StepResult {
  targetRate: number;
  ingest: IngestStats;
  delivery: DeliveryStats;
}

// ---------- k6 ----------

interface K6Metric {
  values: Record<string, number>;
}

/** Reads a k6 handleSummary() object (k6 2.x). */
export function ingestStatsOf(summary: {
  state: { testRunDurationMs?: number };
  metrics: Record<string, K6Metric | undefined>;
}): IngestStats {
  const metric = (name: string): Record<string, number> => {
    const m = summary.metrics[name];
    if (!m) throw new Error(`the k6 summary has no ${name} metric (did the test send anything?)`);
    return m.values;
  };
  const reqs = metric('http_reqs');
  const duration = metric('http_req_duration');
  const value = (values: Record<string, number>, key: string) => values[key] ?? 0;
  return {
    requests: value(reqs, 'count'),
    ratePerS: value(reqs, 'rate'),
    // A k6 "rate" metric counts true values as passes: here, failed requests.
    failed: value(metric('http_req_failed'), 'passes'),
    dropped: summary.metrics['dropped_iterations']?.values['count'] ?? 0,
    p50Ms: value(duration, 'med'),
    p90Ms: value(duration, 'p(90)'),
    p95Ms: value(duration, 'p(95)'),
    p99Ms: value(duration, 'p(99)'),
    maxMs: value(duration, 'max'),
    durationS: (summary.state.testRunDurationMs ?? 0) / 1000,
    statuses: Object.fromEntries(
      Object.entries(summary.metrics)
        .filter(([name, m]) => name.startsWith('status_') && (m?.values['count'] ?? 0) > 0)
        .map(([name, m]) => [name.slice('status_'.length), m?.values['count'] ?? 0]),
    ),
  };
}

// ---------- PostgreSQL ----------

/** Delivery numbers of one step: the events whose payload has `step`. */
export async function deliveryStats(
  pool: Pool,
  tenantId: string,
  step: string,
): Promise<DeliveryStats> {
  const [events] = await query<{ n: number }>(
    pool,
    `SELECT count(*)::int AS n FROM events WHERE tenant_id = $1 AND payload->>'step' = $2`,
    [tenantId, step],
  );
  const [row] = await query<{
    deliveries: number;
    delivered: number;
    p50: number | null;
    p95: number | null;
    p99: number | null;
    max: number | null;
    per_s: number | null;
    drain: number | null;
  }>(
    pool,
    `WITH d AS (
       SELECT e.created_at, dl.delivered_at,
              extract(epoch FROM dl.delivered_at - e.created_at)::float8 AS secs
         FROM events e JOIN deliveries dl ON dl.event_id = e.id
        WHERE e.tenant_id = $1 AND e.payload->>'step' = $2
     )
     SELECT count(*)::int AS deliveries,
            count(delivered_at)::int AS delivered,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY secs) AS p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY secs) AS p95,
            percentile_cont(0.99) WITHIN GROUP (ORDER BY secs) AS p99,
            max(secs) AS max,
            count(delivered_at)
              / nullif(extract(epoch FROM max(delivered_at) - min(created_at))::float8, 0) AS per_s,
            extract(epoch FROM max(delivered_at) - max(created_at))::float8 AS drain
       FROM d`,
    [tenantId, step],
  );
  return {
    events: events?.n ?? 0,
    deliveries: row?.deliveries ?? 0,
    delivered: row?.delivered ?? 0,
    p50S: row?.p50 ?? null,
    p95S: row?.p95 ?? null,
    p99S: row?.p99 ?? null,
    maxS: row?.max ?? null,
    deliveredPerS: row?.per_s ?? null,
    drainS: row?.drain ?? null,
  };
}

// ---------- options and output ----------

export interface LoadOptions {
  /** Target events per second, one step each. */
  steps: number[];
  durationS: number;
  endpoints: number;
  workers: number;
}

const DEFAULTS: LoadOptions = {
  steps: [25, 50, 100, 200, 400],
  durationS: 30,
  endpoints: 24,
  workers: 2,
};

export function parseArgs(argv: string[]): LoadOptions {
  const options = { ...DEFAULTS };
  const positive = (name: string, raw: string) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1)
      throw new Error(`--${name} must be a positive integer, got "${raw}"`);
    return n;
  };
  for (const arg of argv) {
    const [name, raw = ''] = arg.replace(/^--/, '').split('=', 2);
    switch (name) {
      case 'steps':
        options.steps = raw.split(',').map((s) => positive('steps', s));
        break;
      case 'duration':
        options.durationS = positive('duration', raw);
        break;
      case 'endpoints':
        options.endpoints = positive('endpoints', raw);
        break;
      case 'workers':
        options.workers = positive('workers', raw);
        break;
      default:
        throw new Error(
          `unknown option ${arg} (use --steps=25,50 --duration=30 --endpoints=24 --workers=2)`,
        );
    }
  }
  return options;
}

const fixed = (n: number | null, digits: number) => (n === null ? '-' : n.toFixed(digits));

/** The results table of docs/PERF.md. */
export function markdownTable(rows: StepResult[]): string {
  const lines = [
    '| Target events/s | Sent/s | Ingest p50 / p95 / p99 (ms) | Failed | Delivered | E2E p50 / p95 / p99 (s) | Delivered/s | Drain (s) |',
    '| --: | --: | --: | --: | --: | --: | --: | --: |',
  ];
  for (const { targetRate, ingest, delivery: d } of rows) {
    const e2e =
      d.p50S === null ? '-' : `${fixed(d.p50S, 2)} / ${fixed(d.p95S, 2)} / ${fixed(d.p99S, 2)}`;
    lines.push(
      `| ${targetRate} | ${ingest.ratePerS.toFixed(1)} | ${ingest.p50Ms.toFixed(1)} / ` +
        `${ingest.p95Ms.toFixed(1)} / ${ingest.p99Ms.toFixed(1)} | ${ingest.failed} | ` +
        `${d.delivered} / ${d.deliveries} | ${e2e} | ${fixed(d.deliveredPerS, 1)} | ${fixed(d.drainS, 1)} |`,
    );
  }
  return lines.join('\n');
}

export type PowerSource = 'ac' | 'battery' | 'unknown';

/**
 * Win32_Battery.BatteryStatus as printed by PowerShell: 1, 4, 5 = on battery; 2, 3, 6-9 = on AC.
 * Empty = no battery (a desktop), null = could not ask. A laptop on battery runs slower.
 */
export function powerSourceOf(status: string | null): PowerSource {
  if (status === null) return 'unknown';
  const code = status.trim();
  if (code === '') return 'ac';
  if (['1', '4', '5'].includes(code)) return 'battery';
  if (['2', '3', '6', '7', '8', '9'].includes(code)) return 'ac';
  return 'unknown';
}
