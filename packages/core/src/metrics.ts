import { createServer } from 'node:http';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import type { Logger } from './logger';

/**
 * Prometheus metrics (BUILD_SPEC section 9), defined in ONE place so a test can check every name and
 * label. Rules:
 *  - Labels only with a small, fixed set of values (HTTP status, outcome, reason...). Never a tenant,
 *    endpoint or delivery id: every distinct label value is a new time series in Prometheus, and ids
 *    would grow without bound (a "cardinality explosion"). Per-endpoint detail lives in the API
 *    (/v1/endpoints/:id/health) and in PostgreSQL, not in metrics.
 *  - Counters and histograms are updated where the work happens. Queue gauges (retry queue, outbox,
 *    open breakers) are MEASURED at scrape time from PostgreSQL and Redis, so every worker reports the
 *    same truth and nothing drifts. With several workers, use max() over them in queries.
 *  - Served on a separate port (METRICS_HOST + API_METRICS_PORT / WORKER_METRICS_PORT), never through
 *    the public API.
 */

export { Registry };

/** A registry of our own (not prom-client's global one), so tests and processes never share state. */
export function createMetricsRegistry(options: { defaultMetrics?: boolean } = {}): Registry {
  const registry = new Registry();
  // Event loop lag, memory, GC, CPU, open handles: the standard Node.js process metrics.
  if (options.defaultMetrics !== false) collectDefaultMetrics({ register: registry });
  return registry;
}

/**
 * The label values we know in advance. Each one is created at 0 when the process starts: prom-client
 * only creates a labelled series on its first inc(), and a series that is born at 20 between two
 * scrapes hides that first increase from rate() and increase() (seen on the dev stack: 20 successes
 * were invisible and a failure-ratio alert went pending). Values not listed still work; they just
 * appear on first use.
 */
export const METRIC_LABEL_VALUES = {
  ingestStatus: ['200', '202', '400', '401', '403', '413', '422', '500'],
  agentRunStatus: ['completed', 'awaiting_approval', 'failed', 'step_limit'],
  llmDirection: ['input', 'output'],
  attemptOutcome: [
    'success',
    'http_error',
    'timeout',
    'network_error',
    'ssrf_blocked',
    'lease_expired',
  ],
  deferralReason: ['breaker_open', 'rate_limited', 'secret_unavailable'],
  reconcileReason: ['expired_lease', 'overdue_retry', 'stale_pending', 'parked_release'],
  failOpenComponent: ['breaker', 'rate_limiter', 'retry_schedule'],
} as const;

function startAtZero<L extends string>(
  metric: Counter<L>,
  label: L,
  values: readonly string[],
): void {
  for (const value of values) metric.inc({ [label]: value } as Partial<Record<L, string>>, 0);
}

// ---------- api ----------

export interface ApiMetrics {
  /** POST /v1/events by HTTP status (202 accepted, 200 idempotent replay, 4xx rejected...). */
  ingestRequests: Counter<'status'>;
  ingestDuration: Histogram;
  /** Agent runs by their status when the loop ended. */
  agentRuns: Counter<'status'>;
  llmTokens: Counter<'direction'>;
}

export function createApiMetrics(registry: Registry): ApiMetrics {
  const registers = [registry];
  const metrics: ApiMetrics = {
    ingestRequests: new Counter({
      name: 'hookrelay_ingest_requests_total',
      help: 'POST /v1/events requests, by HTTP status code.',
      labelNames: ['status'] as const,
      registers,
    }),
    ingestDuration: new Histogram({
      name: 'hookrelay_ingest_duration_seconds',
      help: 'Time to answer POST /v1/events (auth, validation and the one database transaction).',
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers,
    }),
    agentRuns: new Counter({
      name: 'hookrelay_agent_runs_total',
      help: 'AI agent runs, by status when the loop ended (completed, awaiting_approval, failed, step_limit).',
      labelNames: ['status'] as const,
      registers,
    }),
    llmTokens: new Counter({
      name: 'hookrelay_llm_tokens_total',
      help: 'LLM tokens used by agent runs, input (including cached input) and output.',
      labelNames: ['direction'] as const,
      registers,
    }),
  };
  startAtZero(metrics.ingestRequests, 'status', METRIC_LABEL_VALUES.ingestStatus);
  startAtZero(metrics.agentRuns, 'status', METRIC_LABEL_VALUES.agentRunStatus);
  startAtZero(metrics.llmTokens, 'direction', METRIC_LABEL_VALUES.llmDirection);
  return metrics;
}

// ---------- worker ----------

/** Values measured from PostgreSQL and Redis at scrape time. null = could not be measured. */
export interface QueueSample {
  /** Deliveries waiting in the Redis retry schedule (ZCARD). */
  retryQueueDepth: number | null;
  /** How far behind the scheduler is: now minus the oldest due time, 0 when nothing is overdue. */
  retryLagSeconds: number | null;
  outboxUnpublished: number | null;
  outboxOldestAgeSeconds: number | null;
  /** Endpoints whose breaker is not closed (open, or half-open with a probe). */
  breakersOpen: number | null;
}

export interface WorkerMetrics {
  deliveryAttempts: Counter<'outcome'>;
  attemptDuration: Histogram<'outcome'>;
  /** Event created to delivered, both on the PostgreSQL clock. Includes retries and waits. */
  deliveryE2e: Histogram;
  deadTotal: Counter;
  /** Deliveries put back without using an attempt (breaker open, rate limited, secret unusable). */
  deferrals: Counter<'reason'>;
  reconciled: Counter<'reason'>;
  /** A Redis-backed step failed and the worker carried on without it (BUILD_SPEC 5.8). */
  redisFailOpen: Counter<'component'>;
}

export function createWorkerMetrics(
  registry: Registry,
  options: { sample: () => Promise<QueueSample>; onSampleError?: (err: unknown) => void },
): WorkerMetrics {
  const registers = [registry];

  // One scrape reads five gauges; they share one sample instead of querying five times.
  const sampled = sharedSample(async (): Promise<QueueSample | null> => {
    try {
      return await options.sample();
    } catch (err) {
      options.onSampleError?.(err);
      return null;
    }
  });
  const queueGauge = (name: string, help: string, pick: (s: QueueSample) => number | null) =>
    new Gauge({
      name,
      help,
      registers,
      // prom-client calls this on every scrape, with `this` = the gauge. NaN (not 0) when the value
      // could not be measured: 0 would look like "all good" during a database or Redis outage.
      async collect() {
        const sample = await sampled();
        this.set(sample ? (pick(sample) ?? Number.NaN) : Number.NaN);
      },
    });

  queueGauge(
    'hookrelay_retry_queue_depth',
    'Deliveries waiting in the Redis retry schedule.',
    (s) => s.retryQueueDepth,
  );
  queueGauge(
    'hookrelay_retry_lag_seconds',
    'Now minus the oldest due time in the retry schedule (0 = nothing overdue).',
    (s) => s.retryLagSeconds,
  );
  queueGauge(
    'hookrelay_outbox_unpublished',
    'Outbox rows not yet published to Kafka.',
    (s) => s.outboxUnpublished,
  );
  queueGauge(
    'hookrelay_outbox_oldest_age_seconds',
    'Age of the oldest unpublished outbox row (0 = none).',
    (s) => s.outboxOldestAgeSeconds,
  );
  queueGauge(
    'hookrelay_breakers_open',
    'Endpoints whose circuit breaker is open or half-open.',
    (s) => s.breakersOpen,
  );

  const metrics: WorkerMetrics = {
    deliveryAttempts: new Counter({
      name: 'hookrelay_delivery_attempts_total',
      help: 'Finished delivery attempts, by outcome (success, http_error, timeout, network_error, ssrf_blocked, lease_expired).',
      labelNames: ['outcome'] as const,
      registers,
    }),
    attemptDuration: new Histogram({
      name: 'hookrelay_delivery_attempt_duration_seconds',
      help: 'Duration of one delivery attempt (the HTTP call), by outcome.',
      labelNames: ['outcome'] as const,
      buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
      registers,
    }),
    deliveryE2e: new Histogram({
      name: 'hookrelay_delivery_e2e_seconds',
      help: 'Event created to delivered (delivered_at - events.created_at), retries included.',
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 900, 3600, 14400],
      registers,
    }),
    deadTotal: new Counter({
      name: 'hookrelay_deliveries_dead_total',
      help: 'Deliveries that used up their attempts and went to the dead-letter queue.',
      registers,
    }),
    deferrals: new Counter({
      name: 'hookrelay_deferrals_total',
      help: 'Deliveries deferred without using an attempt, by reason (breaker_open, rate_limited, secret_unavailable).',
      labelNames: ['reason'] as const,
      registers,
    }),
    reconciled: new Counter({
      name: 'hookrelay_reconciled_total',
      help: 'Deliveries the reconciler repaired, by reason (expired_lease, overdue_retry, stale_pending, parked_release).',
      labelNames: ['reason'] as const,
      registers,
    }),
    redisFailOpen: new Counter({
      name: 'hookrelay_redis_fail_open_total',
      help: 'Redis-backed steps skipped because Redis failed, by component (breaker, rate_limiter, retry_schedule).',
      labelNames: ['component'] as const,
      registers,
    }),
  };
  startAtZero(metrics.deliveryAttempts, 'outcome', METRIC_LABEL_VALUES.attemptOutcome);
  for (const outcome of METRIC_LABEL_VALUES.attemptOutcome)
    metrics.attemptDuration.zero({ outcome });
  startAtZero(metrics.deferrals, 'reason', METRIC_LABEL_VALUES.deferralReason);
  startAtZero(metrics.reconciled, 'reason', METRIC_LABEL_VALUES.reconcileReason);
  startAtZero(metrics.redisFailOpen, 'component', METRIC_LABEL_VALUES.failOpenComponent);
  metrics.deadTotal.inc(0);
  return metrics;
}

/**
 * Wraps `fn` so that calls within `windowMs` of the first one share its result (the same promise).
 * Used so one scrape of five gauges runs the database and Redis queries once.
 */
export function sharedSample<T>(
  fn: () => Promise<T>,
  windowMs = 1_000,
  now: () => number = Date.now,
): () => Promise<T> {
  let cached: { at: number; value: Promise<T> } | null = null;
  return () => {
    const t = now();
    if (!cached || t - cached.at > windowMs) cached = { at: t, value: fn() };
    return cached.value;
  };
}

// ---------- server ----------

export interface MetricsServer {
  /** The port actually used (useful when started with port 0 = any free port). */
  port: number;
  close(): Promise<void>;
}

/** A tiny HTTP server for Prometheus: GET /metrics, nothing else. Port 0 = any free port. */
export async function startMetricsServer(options: {
  registry: Registry;
  host: string;
  port: number;
  logger: Logger;
}): Promise<MetricsServer> {
  const { registry, logger } = options;
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path !== '/metrics') {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found\n');
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res
        .writeHead(405, { allow: 'GET', 'content-type': 'text/plain' })
        .end('method not allowed\n');
      return;
    }
    registry.metrics().then(
      (body) => res.writeHead(200, { 'content-type': registry.contentType }).end(body),
      (err: unknown) => {
        logger.error({ err }, 'metrics collection failed');
        res.writeHead(500, { 'content-type': 'text/plain' }).end('metrics collection failed\n');
      },
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : options.port;
  logger.info({ host: options.host, port }, 'metrics server listening');

  return {
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections();
      }),
  };
}
