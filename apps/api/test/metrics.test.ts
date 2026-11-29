import { describe, expect, it } from '@jest/globals';
import { createApiMetrics, createMetricsRegistry, type Registry } from '@hookrelay/core';
import { buildUnitApp } from './helpers';

/** Ingest metrics are counted for POST /v1/events only, rejected requests included. */

async function value(registry: Registry, series: string): Promise<number> {
  const line = (await registry.metrics()).split('\n').find((l) => l.startsWith(`${series} `));
  return line ? Number(line.slice(series.length + 1)) : 0;
}

describe('ingest metrics', () => {
  it('a rejected POST /v1/events (no API key) is counted with its status and timed', async () => {
    const registry = createMetricsRegistry({ defaultMetrics: false });
    const app = buildUnitApp({ metrics: createApiMetrics(registry) });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/events',
        payload: { type: 'order.created', payload: {} },
      });
      expect(res.statusCode).toBe(401);
      expect(await value(registry, 'hookrelay_ingest_requests_total{status="401"}')).toBe(1);
      expect(await value(registry, 'hookrelay_ingest_duration_seconds_count')).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('other routes are not ingest requests', async () => {
    const registry = createMetricsRegistry({ defaultMetrics: false });
    const app = buildUnitApp({ metrics: createApiMetrics(registry) });
    try {
      expect((await app.inject({ method: 'GET', url: '/v1/events' })).statusCode).toBe(401);
      expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/v1/nope' })).statusCode).toBe(404);
      expect(await value(registry, 'hookrelay_ingest_duration_seconds_count')).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('without metrics the app works the same (tests and tools that do not need them)', async () => {
    const app = buildUnitApp();
    try {
      expect((await app.inject({ method: 'POST', url: '/v1/events' })).statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
