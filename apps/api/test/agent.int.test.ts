import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  FakeLlmClient,
  fakeToolCall,
  fakeTurn,
  LlmError,
  query,
  type FakeStep,
  type LlmClient,
  type LlmRequest,
  type Pool,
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

/**
 * The agent API end to end with a scripted model (M6 DoD): runs, audit trail, proposals and the
 * approval flow under the approver's role, idempotency, expiry, limits, tenant isolation.
 */

/** A FakeLlmClient whose script each test replaces. */
class ScriptedLlm implements LlmClient {
  readonly provider = 'fake';
  readonly model = 'scripted';
  private fake = new FakeLlmClient([]);
  script(steps: FakeStep[]): void {
    this.fake = new FakeLlmClient(steps);
  }
  complete(request: LlmRequest) {
    return this.fake.complete(request);
  }
}

interface Run {
  id: string;
  status: string;
  error: string | null;
  diagnosis: Record<string, unknown> | null;
  steps: { kind: string; name: string | null }[];
  actions: {
    id: string;
    tool: string;
    status: string;
    decided_by_key_id: string | null;
    result: unknown;
  }[];
}

describe('agent API', () => {
  let pool: Pool;
  let app: FastifyInstance;
  let noLlmApp: FastifyInstance;
  const llm = new ScriptedLlm();

  beforeAll(() => {
    pool = integrationPool();
    app = buildIntegrationApp(pool, undefined, {
      agent: { ...DEFAULT_AGENT_OPTIONS, llm, runsPerHour: 3 },
    });
    noLlmApp = buildIntegrationApp(pool);
  });

  afterAll(async () => {
    await app.close();
    await noLlmApp.close();
    await pool.end();
  });

  const post = (url: string, key: string, payload?: object) =>
    app.inject({ method: 'POST', url, headers: bearer(key), ...(payload ? { payload } : {}) });
  const get = (url: string, key: string) =>
    app.inject({ method: 'GET', url, headers: bearer(key) });

  async function newEndpoint(t: TestTenant): Promise<string> {
    const res = await post('/v1/endpoints', t.keys.operator, {
      url: 'https://hooks.customer.example/in',
    });
    expect(res.statusCode).toBe(201);
    return res.json<{ id: string }>().id;
  }

  async function startRun(t: TestTenant, endpointId: string, key = t.keys.viewer): Promise<string> {
    const res = await post('/v1/agent/runs', key, { endpoint_id: endpointId });
    expect(res.statusCode).toBe(202);
    return res.json<{ run_id: string }>().run_id;
  }

  async function finished(t: TestTenant, runId: string): Promise<Run> {
    for (let i = 0; i < 200; i++) {
      const run = (await get(`/v1/agent/runs/${runId}`, t.keys.viewer)).json<Run>();
      if (run.status !== 'running') return run;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`run ${runId} did not finish`);
  }

  /** Investigate, propose a pause, and finish with the endpoint as evidence. */
  const proposePause = (endpointId: string): FakeStep[] => [
    fakeTurn([
      fakeToolCall('get_endpoint_config', { endpoint_id: endpointId }),
      fakeToolCall('get_endpoint_health', { endpoint_id: endpointId }),
    ]),
    fakeTurn([
      fakeToolCall('propose_pause_endpoint', {
        endpoint_id: endpointId,
        reason: 'returns 410 Gone',
      }),
      fakeToolCall('submit_diagnosis', {
        category: 'endpoint_gone',
        summary: 'The URL answers 410.',
        evidence: [{ type: 'endpoint', id: endpointId, detail: 'configured URL is gone' }],
        confidence: 'high',
        recommended_next_steps: ['Approve the pause, then fix the URL.'],
      }),
    ]),
  ];

  const auditActions = async (t: TestTenant, action: string) =>
    query<{ actor_key_id: string | null; actor_role: string | null }>(
      pool,
      `SELECT actor_key_id, actor_role FROM audit_log WHERE tenant_id = $1 AND action = $2`,
      [t.id, action],
    );

  it('no LLM configured: config says so and starting a run is a 503', async () => {
    const t = await createTestTenant(pool, 'agent-nollm');
    const config = await noLlmApp.inject({
      method: 'GET',
      url: '/v1/agent/config',
      headers: bearer(t.keys.viewer),
    });
    expect(config.json()).toMatchObject({ llm_configured: false, model: null });
    const res = await noLlmApp.inject({
      method: 'POST',
      url: '/v1/agent/runs',
      headers: bearer(t.keys.viewer),
      payload: {},
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: 'llm_not_configured' } });
  });

  describe('a run and its approval', () => {
    let t: TestTenant;
    let endpointId: string;
    let run: Run;

    beforeAll(async () => {
      t = await createTestTenant(pool, 'agent-run');
      endpointId = await newEndpoint(t);
      llm.script(proposePause(endpointId));
      run = await finished(t, await startRun(t, endpointId));
    });

    it('a viewer can start a read-only investigation; the whole trail is stored', async () => {
      expect(run).toMatchObject({
        status: 'awaiting_approval',
        error: null,
        diagnosis: { category: 'endpoint_gone', diagnosed_by: 'llm' },
      });
      expect(run.steps.map((s) => `${s.kind}:${s.name ?? ''}`)).toEqual([
        'llm:scripted',
        'tool_call:get_endpoint_config',
        'tool_result:get_endpoint_config',
        'tool_call:get_endpoint_health',
        'tool_result:get_endpoint_health',
        'llm:scripted',
        'tool_call:propose_pause_endpoint',
        'tool_result:propose_pause_endpoint',
        'tool_call:submit_diagnosis',
        'tool_result:submit_diagnosis',
      ]);
      expect(run.actions).toEqual([
        expect.objectContaining({ tool: 'propose_pause_endpoint', status: 'pending_approval' }),
      ]);
      // Proposed, NOT executed.
      const [endpoint] = await query<{ status: string }>(
        pool,
        'SELECT status FROM endpoints WHERE id = $1',
        [endpointId],
      );
      expect(endpoint?.status).toBe('active');
    });

    it('a viewer cannot approve; ingest keys cannot even start a run', async () => {
      const actionId = run.actions[0]?.id ?? '';
      expect((await post(`/v1/agent/actions/${actionId}/approve`, t.keys.viewer)).statusCode).toBe(
        403,
      );
      expect((await post('/v1/agent/runs', t.keys.ingest, {})).statusCode).toBe(403);
    });

    it('another tenant sees neither the run nor the action (404)', async () => {
      const other = await createTestTenant(pool, 'agent-other');
      const actionId = run.actions[0]?.id ?? '';
      expect((await get(`/v1/agent/runs/${run.id}`, other.keys.admin)).statusCode).toBe(404);
      expect(
        (await post(`/v1/agent/actions/${actionId}/approve`, other.keys.admin)).statusCode,
      ).toBe(404);
      expect(
        (await post('/v1/agent/runs', other.keys.viewer, { endpoint_id: endpointId })).statusCode,
      ).toBe(404);
    });

    it("approval executes under the APPROVER's key and role; approving again does not execute again", async () => {
      const actionId = run.actions[0]?.id ?? '';
      const results = await Promise.all(
        [1, 2, 3].map(() => post(`/v1/agent/actions/${actionId}/approve`, t.keys.operator)),
      );
      for (const res of results) expect(res.statusCode).toBe(200);
      const again = await post(`/v1/agent/actions/${actionId}/approve`, t.keys.operator);
      expect(again.json()).toMatchObject({
        status: 'executed',
        decided_by_key_id: t.keyIds.operator,
      });

      const [endpoint] = await query<{ status: string; pause_reason: string | null }>(
        pool,
        'SELECT status, pause_reason FROM endpoints WHERE id = $1',
        [endpointId],
      );
      expect(endpoint).toMatchObject({
        status: 'paused',
        pause_reason: expect.stringContaining('AI agent'),
      });
      // Exactly one pause, done by the operator who approved (not by the viewer who asked the agent).
      expect(await auditActions(t, 'endpoint.pause')).toEqual([
        { actor_key_id: t.keyIds.operator, actor_role: 'operator' },
      ]);
      expect(await auditActions(t, 'agent.action.approve')).toHaveLength(1);
      expect((await finished(t, run.id)).status).toBe('completed');
    });
  });

  describe('rejection and expiry', () => {
    it('a rejected proposal cannot be approved afterwards', async () => {
      const t = await createTestTenant(pool, 'agent-reject');
      const endpointId = await newEndpoint(t);
      llm.script(proposePause(endpointId));
      const run = await finished(t, await startRun(t, endpointId));
      const actionId = run.actions[0]?.id ?? '';

      const rejected = await post(`/v1/agent/actions/${actionId}/reject`, t.keys.operator, {
        note: 'not yet',
      });
      expect(rejected.json()).toMatchObject({ status: 'rejected', decision_note: 'not yet' });
      const approve = await post(`/v1/agent/actions/${actionId}/approve`, t.keys.operator);
      expect(approve.statusCode).toBe(409);
      expect((await finished(t, run.id)).status).toBe('completed');
    });

    it('a proposal older than 30 minutes expires and cannot be approved', async () => {
      const t = await createTestTenant(pool, 'agent-expiry');
      const endpointId = await newEndpoint(t);
      llm.script(proposePause(endpointId));
      const run = await finished(t, await startRun(t, endpointId));
      const actionId = run.actions[0]?.id ?? '';
      await query(
        pool,
        `UPDATE agent_actions SET proposed_at = now() - interval '31 minutes' WHERE id = $1`,
        [actionId],
      );

      const res = await post(`/v1/agent/actions/${actionId}/approve`, t.keys.admin);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: 'action_expired' } });
      const after = await finished(t, run.id);
      expect(after.actions[0]?.status).toBe('expired');
      expect(after.status).toBe('completed');
    });
  });

  describe('replay proposal', () => {
    it('approving propose_replay_dead replays the dead deliveries in a new round', async () => {
      const t = await createTestTenant(pool, 'agent-replay');
      const endpointId = await newEndpoint(t);
      const event = await post('/v1/events', t.keys.ingest, {
        type: 'order.created',
        payload: { n: 1 },
      });
      expect(event.statusCode).toBe(202);
      await query(
        pool,
        `UPDATE deliveries SET status = 'dead', dead_at = now() WHERE endpoint_id = $1`,
        [endpointId],
      );
      llm.script([
        fakeTurn([fakeToolCall('get_endpoint_health', { endpoint_id: endpointId })]),
        fakeTurn([
          fakeToolCall('propose_replay_dead', { endpoint_id: endpointId, max: 10 }),
          fakeToolCall('submit_diagnosis', {
            category: 'recovered_replay_needed',
            summary: 'Recovered; one dead delivery is left.',
            evidence: [{ type: 'endpoint', id: endpointId, detail: 'healthy again, 1 dead' }],
            confidence: 'medium',
            recommended_next_steps: ['Approve the replay.'],
          }),
        ]),
      ]);
      const run = await finished(t, await startRun(t, endpointId));
      const approved = await post(
        `/v1/agent/actions/${run.actions[0]?.id ?? ''}/approve`,
        t.keys.operator,
      );
      expect(approved.json()).toMatchObject({ status: 'executed', result: { replayed: 1 } });
      const [delivery] = await query<{ status: string; round: number }>(
        pool,
        'SELECT status, round FROM deliveries WHERE endpoint_id = $1',
        [endpointId],
      );
      expect(delivery).toEqual({ status: 'pending', round: 2 });
    });
  });

  describe('limits', () => {
    it('one running run per tenant (database-enforced), then the next one is allowed', async () => {
      const t = await createTestTenant(pool, 'agent-concurrency');
      const endpointId = await newEndpoint(t);
      const slow: FakeStep = () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve(
                fakeTurn([
                  fakeToolCall('submit_diagnosis', {
                    category: 'no_issue_found',
                    summary: 'Healthy.',
                    evidence: [],
                    confidence: 'medium',
                    recommended_next_steps: [],
                  }),
                ]),
              ),
            600,
          ),
        );
      llm.script([slow]);
      const first = await startRun(t, endpointId);
      const second = await post('/v1/agent/runs', t.keys.viewer, { endpoint_id: endpointId });
      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ error: { code: 'agent_run_in_progress' } });
      expect((await finished(t, first)).status).toBe('completed');

      llm.script([slow]);
      expect((await finished(t, await startRun(t, endpointId))).status).toBe('completed');
    });

    it('a run left running by a crashed process does not block the tenant forever', async () => {
      const t = await createTestTenant(pool, 'agent-stale');
      const endpointId = await newEndpoint(t);
      const [stale] = await query<{ id: string }>(
        pool,
        `INSERT INTO agent_runs (tenant_id, created_by_key_id, goal, status, started_at)
         VALUES ($1, $2, 'old', 'running', now() - interval '10 minutes') RETURNING id`,
        [t.id, t.keyIds.viewer],
      );
      llm.script(proposePause(endpointId));
      await finished(t, await startRun(t, endpointId));
      const [old] = await query<{ status: string; error: string | null }>(
        pool,
        'SELECT status, error FROM agent_runs WHERE id = $1',
        [stale?.id],
      );
      expect(old).toEqual({ status: 'failed', error: 'interrupted' });
    });

    it('runs per hour per tenant (3 in this test app): the next one is a 429', async () => {
      const t = await createTestTenant(pool, 'agent-hourly');
      const endpointId = await newEndpoint(t);
      for (let i = 0; i < 3; i++) {
        llm.script(proposePause(endpointId));
        await finished(t, await startRun(t, endpointId));
      }
      const res = await post('/v1/agent/runs', t.keys.viewer, { endpoint_id: endpointId });
      expect(res.statusCode).toBe(429);
      expect(res.json()).toMatchObject({ error: { code: 'agent_rate_limited' } });
    });

    it('a provider that keeps failing ends the run as failed, with the reason', async () => {
      const t = await createTestTenant(pool, 'agent-provider');
      const endpointId = await newEndpoint(t);
      llm.script([new LlmError('bad request', false)]);
      const run = await finished(t, await startRun(t, endpointId));
      expect(run).toMatchObject({
        status: 'failed',
        error: 'provider_error',
        diagnosis: { partial: true },
      });
    });
  });
});
