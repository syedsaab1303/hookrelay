import { describe, expect, it } from '@jest/globals';
import {
  createApiMetrics,
  createMetricsRegistry,
  createWorkerMetrics,
  sharedSample,
  startMetricsServer,
  type QueueSample,
  type Registry,
} from '../src/metrics';
import { createLogger } from '../src/logger';

/** BUILD_SPEC section 9, every metric with its labels. */
const API_METRICS: Record<string, string[]> = {
  hookrelay_ingest_requests_total: ['status'],
  hookrelay_ingest_duration_seconds: [],
  hookrelay_agent_runs_total: ['status'],
  hookrelay_llm_tokens_total: ['direction'],
};
const WORKER_METRICS: Record<string, string[]> = {
  hookrelay_delivery_attempts_total: ['outcome'],
  hookrelay_delivery_attempt_duration_seconds: ['outcome'],
  hookrelay_delivery_e2e_seconds: [],
  hookrelay_deliveries_dead_total: [],
  hookrelay_deferrals_total: ['reason'],
  hookrelay_retry_queue_depth: [],
  hookrelay_retry_lag_seconds: [],
  hookrelay_outbox_unpublished: [],
  hookrelay_outbox_oldest_age_seconds: [],
  hookrelay_breakers_open: [],
  hookrelay_reconciled_total: ['reason'],
  hookrelay_redis_fail_open_total: ['component'],
};

/** Labels whose values are bounded. Ids (tenant, endpoint, delivery...) would explode cardinality. */
const BOUNDED_LABELS = new Set(['status', 'outcome', 'reason', 'component', 'direction']);

const sample = (over: Partial<QueueSample> = {}): QueueSample => ({
  retryQueueDepth: 4,
  retryLagSeconds: 1.5,
  outboxUnpublished: 7,
  outboxOldestAgeSeconds: 12.25,
  breakersOpen: 2,
  ...over,
});

/** The value of an unlabelled gauge or counter as a number (prom-client writes NaN as "Nan"). */
function numberOf(text: string, name: string): number {
  const raw = valueOf(text, name);
  if (raw === undefined) throw new Error(`metric ${name} missing`);
  return Number(raw);
}

/** The value of an unlabelled gauge or counter, from the text exposition. */
function valueOf(text: string, name: string): string | undefined {
  return text
    .split('\n')
    .find((line) => line.startsWith(`${name} `))
    ?.slice(name.length + 1);
}

describe('metric definitions', () => {
  it('the api registers the section 9 api metrics with exactly the expected labels', () => {
    const registry = createMetricsRegistry({ defaultMetrics: false });
    createApiMetrics(registry);
    expect(definitions(registry)).toEqual(API_METRICS);
  });

  it('the worker registers the section 9 worker metrics with exactly the expected labels', () => {
    const registry = createMetricsRegistry({ defaultMetrics: false });
    createWorkerMetrics(registry, { sample: async () => sample() });
    expect(definitions(registry)).toEqual(WORKER_METRICS);
  });

  it('no metric uses an unbounded label such as tenant_id or endpoint_id', () => {
    const registry = createMetricsRegistry({ defaultMetrics: false });
    createApiMetrics(registry);
    createWorkerMetrics(registry, { sample: async () => sample() });
    for (const labels of Object.values(definitions(registry))) {
      for (const label of labels) expect(BOUNDED_LABELS).toContain(label);
    }
  });

  it('includes the default Node.js process metrics unless turned off', async () => {
    const withDefaults = await createMetricsRegistry().metrics();
    expect(withDefaults).toContain('nodejs_eventloop_lag_seconds');
    expect(withDefaults).toContain('process_resident_memory_bytes');
    const without = await createMetricsRegistry({ defaultMetrics: false }).metrics();
    expect(without).toBe('\n');
  });
});

describe('known label values start at 0', () => {
  // prom-client creates a labelled series on its first inc(). A series that is born at 20 between two
  // scrapes hides that first increase from rate(): found on the dev stack, where 20 successes were
  // invisible and an attempt failure-ratio alert went pending. So every known value starts at 0.
  it('worker counters exist at 0 for every outcome, reason and component', async () => {
    const registry = createMetricsRegistry({ defaultMetrics: false });
    createWorkerMetrics(registry, { sample: async () => sample() });
    const text = await registry.metrics();
    for (const outcome of [
      'success',
      'http_error',
      'timeout',
      'network_error',
      'ssrf_blocked',
      'lease_expired',
    ]) {
      expect(text).toContain(`hookrelay_delivery_attempts_total{outcome="${outcome}"} 0`);
      expect(text).toContain(
        `hookrelay_delivery_attempt_duration_seconds_count{outcome="${outcome}"} 0`,
      );
    }
    for (const reason of ['breaker_open', 'rate_limited', 'secret_unavailable']) {
      expect(text).toContain(`hookrelay_deferrals_total{reason="${reason}"} 0`);
    }
    for (const reason of ['expired_lease', 'overdue_retry', 'stale_pending', 'parked_release']) {
      expect(text).toContain(`hookrelay_reconciled_total{reason="${reason}"} 0`);
    }
    for (const component of ['breaker', 'rate_limiter', 'retry_schedule']) {
      expect(text).toContain(`hookrelay_redis_fail_open_total{component="${component}"} 0`);
    }
    expect(text).toContain('hookrelay_deliveries_dead_total 0');
  });

  it('api counters exist at 0 for the usual ingest statuses, run statuses and token directions', async () => {
    const registry = createMetricsRegistry({ defaultMetrics: false });
    createApiMetrics(registry);
    const text = await registry.metrics();
    for (const status of ['200', '202', '400', '401', '403', '413', '422', '500']) {
      expect(text).toContain(`hookrelay_ingest_requests_total{status="${status}"} 0`);
    }
    for (const status of ['completed', 'awaiting_approval', 'failed', 'step_limit']) {
      expect(text).toContain(`hookrelay_agent_runs_total{status="${status}"} 0`);
    }
    expect(text).toContain('hookrelay_llm_tokens_total{direction="input"} 0');
    expect(text).toContain('hookrelay_llm_tokens_total{direction="output"} 0');
  });
});

describe('worker gauges (measured at scrape time)', () => {
  it('reports the sampled queue values', async () => {
    const registry = createMetricsRegistry({ defaultMetrics: false });
    createWorkerMetrics(registry, { sample: async () => sample() });
    const text = await registry.metrics();
    expect(valueOf(text, 'hookrelay_retry_queue_depth')).toBe('4');
    expect(valueOf(text, 'hookrelay_retry_lag_seconds')).toBe('1.5');
    expect(valueOf(text, 'hookrelay_outbox_unpublished')).toBe('7');
    expect(valueOf(text, 'hookrelay_outbox_oldest_age_seconds')).toBe('12.25');
    expect(valueOf(text, 'hookrelay_breakers_open')).toBe('2');
  });

  it('a value that could not be measured is NaN, not a reassuring 0', async () => {
    const registry = createMetricsRegistry({ defaultMetrics: false });
    createWorkerMetrics(registry, {
      sample: async () => sample({ retryQueueDepth: null, breakersOpen: null }),
    });
    const text = await registry.metrics();
    expect(numberOf(text, 'hookrelay_retry_queue_depth')).toBeNaN();
    expect(numberOf(text, 'hookrelay_breakers_open')).toBeNaN();
    expect(valueOf(text, 'hookrelay_outbox_unpublished')).toBe('7');
  });

  it('a failing sampler makes every gauge NaN and does not break the scrape', async () => {
    const registry = createMetricsRegistry({ defaultMetrics: false });
    const metrics = createWorkerMetrics(registry, {
      sample: async () => {
        throw new Error('postgres down');
      },
    });
    metrics.deadTotal.inc();
    const text = await registry.metrics();
    expect(numberOf(text, 'hookrelay_outbox_unpublished')).toBeNaN();
    expect(valueOf(text, 'hookrelay_deliveries_dead_total')).toBe('1');
  });

  it('one scrape samples the database and Redis once, not once per gauge', async () => {
    let calls = 0;
    const registry = createMetricsRegistry({ defaultMetrics: false });
    createWorkerMetrics(registry, {
      sample: async () => {
        calls += 1;
        return sample();
      },
    });
    await registry.metrics();
    expect(calls).toBe(1);
  });
});

describe('sharedSample', () => {
  it('reuses one in-flight result within the time window, then samples again', async () => {
    let clock = 0;
    let calls = 0;
    const get = sharedSample(
      async () => {
        calls += 1;
        return calls;
      },
      1_000,
      () => clock,
    );
    expect(await Promise.all([get(), get()])).toEqual([1, 1]);
    clock = 999;
    expect(await get()).toBe(1);
    clock = 1_001;
    expect(await get()).toBe(2);
  });
});

describe('metrics server', () => {
  const logger = createLogger({ service: 'metrics-test', level: 'silent' });

  it('serves GET /metrics in the Prometheus text format and 404 elsewhere', async () => {
    const registry = createMetricsRegistry({ defaultMetrics: false });
    createApiMetrics(registry).ingestRequests.inc({ status: '202' });
    const server = await startMetricsServer({ registry, host: '127.0.0.1', port: 0, logger });
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/metrics`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/plain');
      expect(await res.text()).toContain('hookrelay_ingest_requests_total{status="202"} 1');

      expect((await fetch(`http://127.0.0.1:${server.port}/`)).status).toBe(404);
      expect(
        (await fetch(`http://127.0.0.1:${server.port}/metrics`, { method: 'POST' })).status,
      ).toBe(405);
    } finally {
      await server.close();
    }
  });
});

/** name -> label names of every metric in the registry. */
function definitions(registry: Registry): Record<string, string[]> {
  return Object.fromEntries(
    registry.getMetricsAsArray().map((metric) => {
      // prom-client keeps the declared label names on the metric object; its types do not show them.
      const { name, labelNames } = metric as unknown as { name: string; labelNames: string[] };
      return [name, [...labelNames]];
    }),
  );
}
