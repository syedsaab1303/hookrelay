import { describe, expect, it } from '@jest/globals';
import { createMetricsRegistry, createWorkerMetrics, type Registry } from '@hookrelay/core';
import { observeProcessResult, observeReconcile } from '../src/metrics';
import type { ProcessResult } from '../src/process-message';

/** Fresh metrics per test; the queue gauges are not under test here. */
function setup(): { registry: Registry; metrics: ReturnType<typeof createWorkerMetrics> } {
  const registry = createMetricsRegistry({ defaultMetrics: false });
  const metrics = createWorkerMetrics(registry, {
    sample: async () => ({
      retryQueueDepth: 0,
      retryLagSeconds: 0,
      outboxUnpublished: 0,
      outboxOldestAgeSeconds: 0,
      breakersOpen: 0,
    }),
  });
  return { registry, metrics };
}

/** One series' value from the text exposition, e.g. `hookrelay_deferrals_total{reason="x"}`. */
async function value(registry: Registry, series: string): Promise<number> {
  const line = (await registry.metrics()).split('\n').find((l) => l.startsWith(`${series} `));
  return line ? Number(line.slice(series.length + 1)) : 0;
}

/** All delivery attempts, any outcome. */
async function attemptsTotal(registry: Registry): Promise<number> {
  return (await registry.metrics())
    .split('\n')
    .filter((l) => l.startsWith('hookrelay_delivery_attempts_total{'))
    .reduce((sum, l) => sum + Number(l.split(' ')[1]), 0);
}

const attempted = (
  over: Partial<Extract<ProcessResult, { kind: 'attempted' }>>,
): ProcessResult => ({
  kind: 'attempted',
  eventId: 'e1',
  attemptNo: 1,
  outcome: 'success',
  statusCode: 200,
  latencyMs: 120,
  status: 'delivered',
  leaseLost: false,
  nextAttemptAtMs: null,
  e2eSeconds: 0.4,
  ...over,
});

describe('observeProcessResult', () => {
  it('a delivered attempt counts one success, its duration and the end-to-end time', async () => {
    const { registry, metrics } = setup();
    observeProcessResult(metrics, attempted({}));
    expect(await value(registry, 'hookrelay_delivery_attempts_total{outcome="success"}')).toBe(1);
    expect(
      await value(registry, 'hookrelay_delivery_attempt_duration_seconds_count{outcome="success"}'),
    ).toBe(1);
    expect(
      await value(registry, 'hookrelay_delivery_attempt_duration_seconds_sum{outcome="success"}'),
    ).toBeCloseTo(0.12);
    expect(await value(registry, 'hookrelay_delivery_e2e_seconds_count')).toBe(1);
    expect(await value(registry, 'hookrelay_delivery_e2e_seconds_sum')).toBeCloseTo(0.4);
    expect(await value(registry, 'hookrelay_deliveries_dead_total')).toBe(0);
  });

  it('a failed attempt that is retried counts by outcome and has no end-to-end time', async () => {
    const { registry, metrics } = setup();
    observeProcessResult(
      metrics,
      attempted({ outcome: 'http_error', statusCode: 503, status: 'retrying', e2eSeconds: null }),
    );
    expect(await value(registry, 'hookrelay_delivery_attempts_total{outcome="http_error"}')).toBe(
      1,
    );
    expect(await value(registry, 'hookrelay_delivery_e2e_seconds_count')).toBe(0);
    expect(await value(registry, 'hookrelay_deliveries_dead_total')).toBe(0);
  });

  it('the last failed attempt of a round counts a dead delivery', async () => {
    const { registry, metrics } = setup();
    observeProcessResult(
      metrics,
      attempted({ outcome: 'timeout', statusCode: null, status: 'dead', e2eSeconds: null }),
    );
    expect(await value(registry, 'hookrelay_delivery_attempts_total{outcome="timeout"}')).toBe(1);
    expect(await value(registry, 'hookrelay_deliveries_dead_total')).toBe(1);
  });

  it('a deferral counts by reason and is not an attempt', async () => {
    const { registry, metrics } = setup();
    observeProcessResult(metrics, { kind: 'deferred', reason: 'breaker_open', untilMs: 1 });
    observeProcessResult(metrics, { kind: 'deferred', reason: 'rate_limited', untilMs: 1 });
    observeProcessResult(metrics, { kind: 'deferred', reason: 'rate_limited', untilMs: 2 });
    expect(await value(registry, 'hookrelay_deferrals_total{reason="breaker_open"}')).toBe(1);
    expect(await value(registry, 'hookrelay_deferrals_total{reason="rate_limited"}')).toBe(2);
    expect(await attemptsTotal(registry)).toBe(0);
  });

  it('skips and parks are not counted (they are duplicates and no-ops, not work)', async () => {
    const { registry, metrics } = setup();
    observeProcessResult(metrics, { kind: 'skipped', reason: 'already_delivered' });
    observeProcessResult(metrics, { kind: 'parked' });
    expect(await attemptsTotal(registry)).toBe(0);
    expect(await value(registry, 'hookrelay_deferrals_total{reason="breaker_open"}')).toBe(0);
  });
});

describe('observeReconcile', () => {
  it('counts each repair by reason, expired leases as lease_expired attempts, and the dead', async () => {
    const { registry, metrics } = setup();
    observeReconcile(metrics, { expiredLeases: 3, dead: 1, retrying: 2, pending: 4, released: 5 });
    expect(await value(registry, 'hookrelay_reconciled_total{reason="expired_lease"}')).toBe(3);
    expect(await value(registry, 'hookrelay_reconciled_total{reason="overdue_retry"}')).toBe(2);
    expect(await value(registry, 'hookrelay_reconciled_total{reason="stale_pending"}')).toBe(4);
    expect(await value(registry, 'hookrelay_reconciled_total{reason="parked_release"}')).toBe(5);
    expect(
      await value(registry, 'hookrelay_delivery_attempts_total{outcome="lease_expired"}'),
    ).toBe(3);
    expect(await value(registry, 'hookrelay_deliveries_dead_total')).toBe(1);
  });

  it('a quiet run adds nothing', async () => {
    const { registry, metrics } = setup();
    observeReconcile(metrics, { expiredLeases: 0, dead: 0, retrying: 0, pending: 0, released: 0 });
    for (const reason of ['expired_lease', 'overdue_retry', 'stale_pending', 'parked_release']) {
      expect(await value(registry, `hookrelay_reconciled_total{reason="${reason}"}`)).toBe(0);
    }
    expect(await attemptsTotal(registry)).toBe(0);
  });
});
