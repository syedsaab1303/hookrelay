import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  createApiMetrics,
  createMetricsRegistry,
  FakeLlmClient,
  fakeToolCall,
  fakeTurn,
  type Pool,
  type Registry,
} from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_AGENT_OPTIONS } from '../src/app';
import {
  bearer,
  buildIntegrationApp,
  createTestTenant,
  integrationPool,
  type TestTenant,
} from './helpers';

/** Integration: the api's metrics while it really ingests events and runs the agent. */

async function value(registry: Registry, series: string): Promise<number> {
  const line = (await registry.metrics()).split('\n').find((l) => l.startsWith(`${series} `));
  return line ? Number(line.slice(series.length + 1)) : 0;
}

describe('api metrics', () => {
  let pool: Pool;
  let app: FastifyInstance;
  let registry: Registry;
  let t: TestTenant;

  beforeAll(async () => {
    pool = integrationPool();
    registry = createMetricsRegistry({ defaultMetrics: false });
    // One scripted turn: finish at once with "no issue" (100 input + 50 output tokens per turn).
    const llm = new FakeLlmClient([
      fakeTurn([
        fakeToolCall('submit_diagnosis', {
          category: 'no_issue_found',
          summary: 'Nothing to investigate.',
          evidence: [],
          confidence: 'high',
          recommended_next_steps: ['None.'],
        }),
      ]),
    ]);
    app = buildIntegrationApp(pool, undefined, {
      metrics: createApiMetrics(registry),
      agent: { ...DEFAULT_AGENT_OPTIONS, llm },
    });
    // A tenant without endpoints: events fan out to nobody, so no outbox rows are left behind.
    t = await createTestTenant(pool, 'metrics');
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('counts ingest requests by status: accepted, idempotent replay, key reuse, forbidden role', async () => {
    const send = (key: string, payload: object, idempotencyKey: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/events',
        headers: { ...bearer(key), 'idempotency-key': idempotencyKey },
        payload,
      });
    const body = { type: 'order.created', payload: { order_id: 'ord_1' } };

    expect((await send(t.keys.ingest, body, 'metrics-1')).statusCode).toBe(202);
    expect((await send(t.keys.ingest, body, 'metrics-1')).statusCode).toBe(200);
    expect(
      (await send(t.keys.ingest, { ...body, payload: { order_id: 'other' } }, 'metrics-1'))
        .statusCode,
    ).toBe(422);
    expect((await send(t.keys.viewer, body, 'metrics-2')).statusCode).toBe(403);

    expect(await value(registry, 'hookrelay_ingest_requests_total{status="202"}')).toBe(1);
    expect(await value(registry, 'hookrelay_ingest_requests_total{status="200"}')).toBe(1);
    expect(await value(registry, 'hookrelay_ingest_requests_total{status="422"}')).toBe(1);
    expect(await value(registry, 'hookrelay_ingest_requests_total{status="403"}')).toBe(1);
    expect(await value(registry, 'hookrelay_ingest_duration_seconds_count')).toBe(4);
  });

  it('counts a finished agent run by status and its tokens by direction', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/agent/runs',
      headers: bearer(t.keys.viewer),
      payload: {},
    });
    expect(res.statusCode).toBe(202);
    const runId = res.json<{ run_id: string }>().run_id;

    for (let i = 0; i < 100; i += 1) {
      const run = await app.inject({
        method: 'GET',
        url: `/v1/agent/runs/${runId}`,
        headers: bearer(t.keys.viewer),
      });
      if (run.json<{ status: string }>().status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(await value(registry, 'hookrelay_agent_runs_total{status="completed"}')).toBe(1);
    expect(await value(registry, 'hookrelay_llm_tokens_total{direction="input"}')).toBe(100);
    expect(await value(registry, 'hookrelay_llm_tokens_total{direction="output"}')).toBe(50);
  });
});
