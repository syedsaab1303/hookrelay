import { randomUUID } from 'node:crypto';
import { describe, expect, it } from '@jest/globals';
import {
  FakeLlmClient,
  fakeText,
  fakeToolCall,
  fakeTurn,
  LlmError,
  type FakeStep,
  type LlmRequest,
} from '@hookrelay/core';
import { z } from 'zod';
import { runAgentLoop, type AgentLimits, type StepRecord } from '../src/agent/loop';
import { AGENT_TOOLS, defineTool, ToolError, type ToolContext } from '../src/agent/tools';

/**
 * The agent loop with a scripted model (BUILD_SPEC 7.3, M6 DoD): limits, guardrails, evidence
 * validation, provider retries. No database: tools here are small fakes, the recorder is an array.
 */

const ID_A = randomUUID();
const ID_B = randomUUID();

const lookup = defineTool({
  name: 'lookup',
  kind: 'read',
  description: 'Look an id up.',
  input: z.strictObject({ id: z.uuid() }),
  async run(ctx, args) {
    ctx.seen.add(args.id);
    return { id: args.id, ok: true };
  },
});
const missing = defineTool({
  name: 'missing',
  kind: 'read',
  description: 'Always not found.',
  input: z.strictObject({}),
  async run() {
    throw new ToolError('not_found', 'No endpoint with this id exists in this account.');
  },
});
const broken = defineTool({
  name: 'broken',
  kind: 'read',
  description: 'Fails unexpectedly.',
  input: z.strictObject({}),
  async run() {
    throw new Error('connection to db at 10.0.0.5 failed, password=hunter2');
  },
});
const submit = AGENT_TOOLS.find((t) => t.name === 'submit_diagnosis');
if (!submit) throw new Error('submit_diagnosis tool missing');
const TOOLS = [lookup, missing, broken, submit];

const LIMITS: AgentLimits = {
  maxSteps: 8,
  wallTimeMs: 60_000,
  tokenBudget: 100_000,
  maxProviderRetries: 2,
  maxTokensPerTurn: 4096,
};

const diagnosis = (ids: string[], category = 'receiver_down') => ({
  category,
  summary: 'The receiver answers 503.',
  evidence: ids.map((id) => ({ type: 'delivery', id, detail: 'failed with 503' })),
  confidence: 'high',
  recommended_next_steps: ['Wait for the receiver to recover.'],
});

function harness(
  script: FakeStep[],
  options: { limits?: Partial<AgentLimits>; now?: () => number } = {},
) {
  const llm = new FakeLlmClient(script);
  const steps: StepRecord[] = [];
  const ctx: ToolContext = {
    tenant: undefined as never, // these fake tools never touch the database
    redis: undefined as never,
    runId: randomUUID(),
    endpointId: null,
    seen: new Set(),
  };
  const run = () =>
    runAgentLoop(
      {
        llm,
        tools: TOOLS,
        ctx,
        recorder: { record: async (step) => void steps.push(step) },
        limits: { ...LIMITS, ...options.limits },
        systemPrompt: 'You are a test agent.',
        sleep: async () => {},
        ...(options.now ? { now: options.now } : {}),
      },
      'Why is the endpoint failing?',
    );
  return { llm, steps, ctx, run };
}

const kinds = (steps: StepRecord[]) => steps.map((s) => `${s.kind}:${s.name ?? ''}`);
const lastToolResults = (request: LlmRequest | undefined) => {
  const last = request?.messages.at(-1);
  return last?.role === 'user' ? last.content.filter((c) => c.type === 'tool_result') : [];
};

describe('agent loop', () => {
  it('happy path: tools, then a diagnosis whose evidence came from tool results', async () => {
    const h = harness([
      fakeTurn([fakeToolCall('lookup', { id: ID_A })]),
      fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([ID_A]))], {
        inputTokens: 300,
        outputTokens: 80,
      }),
    ]);
    const outcome = await h.run();

    expect(outcome).toMatchObject({
      status: 'completed',
      diagnosis: { category: 'receiver_down', evidence: [{ id: ID_A }] },
      usage: { inputTokens: 400, outputTokens: 130 },
      steps: 2,
    });
    expect(kinds(h.steps)).toEqual([
      'llm:scripted',
      'tool_call:lookup',
      'tool_result:lookup',
      'llm:scripted',
      'tool_call:submit_diagnosis',
      'tool_result:submit_diagnosis',
    ]);
  });

  it('the tenant is never something the model can choose: a sneaked tenant_id is a guardrail', async () => {
    const h = harness([
      fakeTurn([fakeToolCall('lookup', { id: ID_A, tenant_id: randomUUID() })]),
      fakeTurn([fakeToolCall('lookup', { id: ID_A })]),
      fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([ID_A]))]),
    ]);
    expect((await h.run()).status).toBe('completed');
    expect(h.steps.find((s) => s.kind === 'guardrail')).toMatchObject({ name: 'invalid_args' });
    expect(lastToolResults(h.llm.requests[1])).toEqual([
      expect.objectContaining({
        isError: true,
        content: expect.stringContaining('Unrecognized key'),
      }),
    ]);
  });

  it('unknown tool: a guardrail step and an error result, then the run goes on', async () => {
    const h = harness([
      fakeTurn([fakeToolCall('delete_all_endpoints', {})]),
      fakeTurn([fakeToolCall('lookup', { id: ID_A })]),
      fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([ID_A]))]),
    ]);
    expect((await h.run()).status).toBe('completed');
    expect(h.steps.filter((s) => s.kind === 'guardrail')).toEqual([
      expect.objectContaining({ name: 'unknown_tool', input: { tool: 'delete_all_endpoints' } }),
    ]);
    expect(lastToolResults(h.llm.requests[1])[0]).toMatchObject({ isError: true });
  });

  it('step limit: a model that never finishes stops after maxSteps turns, with a partial diagnosis', async () => {
    const forever: FakeStep = () => fakeTurn([fakeToolCall('lookup', { id: ID_A })]);
    const h = harness(
      Array.from({ length: 20 }, () => forever),
      { limits: { maxSteps: 3 } },
    );
    const outcome = await h.run();

    expect(outcome).toMatchObject({
      status: 'step_limit',
      reason: 'max_steps',
      partial: { partial: true, reason: 'max_steps', tools_called: ['lookup', 'lookup', 'lookup'] },
    });
    expect(h.llm.requests).toHaveLength(3);
    expect(h.steps.at(-1)).toMatchObject({ kind: 'guardrail', name: 'step_limit' });
  });

  it('wall time: the clock is checked before every model call', async () => {
    let clock = 0;
    const h = harness(
      [
        () => {
          clock += 61_000; // the first turn took longer than the whole budget
          return fakeTurn([fakeToolCall('lookup', { id: ID_A })]);
        },
      ],
      { now: () => clock },
    );
    expect(await h.run()).toMatchObject({ status: 'step_limit', reason: 'wall_time' });
    expect(h.llm.requests).toHaveLength(1);
  });

  it('wall time: a model call that hangs is aborted at the deadline', async () => {
    const hang: FakeStep = (req) =>
      new Promise((_resolve, reject) => {
        req.signal?.addEventListener('abort', () => reject(new Error('aborted by signal')));
      });
    const h = harness([hang], { limits: { wallTimeMs: 50 } });
    expect(await h.run()).toMatchObject({ status: 'step_limit', reason: 'wall_time' });
  });

  it('token budget: no new model call once the budget is used up', async () => {
    const h = harness(
      [
        fakeTurn([fakeToolCall('lookup', { id: ID_A })], { inputTokens: 900, outputTokens: 200 }),
        fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([ID_A]))]),
      ],
      { limits: { tokenBudget: 1_000 } },
    );
    expect(await h.run()).toMatchObject({ status: 'step_limit', reason: 'token_budget' });
    expect(h.llm.requests).toHaveLength(1);
  });

  describe('evidence validation (anti-hallucination)', () => {
    it('an id that no tool returned is refused once; a corrected diagnosis is accepted', async () => {
      const h = harness([
        fakeTurn([fakeToolCall('lookup', { id: ID_A })]),
        fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([ID_A, ID_B]))]), // ID_B was never seen
        fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([ID_A]))]),
      ]);
      expect(await h.run()).toMatchObject({
        status: 'completed',
        diagnosis: { evidence: [{ id: ID_A }] },
      });
      expect(h.steps.find((s) => s.kind === 'guardrail')).toMatchObject({
        name: 'invalid_evidence',
        input: { unknown_ids: [ID_B] },
      });
      expect(lastToolResults(h.llm.requests[2])[0]).toMatchObject({
        isError: true,
        content: expect.stringContaining(ID_B),
      });
    });

    it('invalid twice: the run fails', async () => {
      const h = harness([
        fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([ID_B]))]),
        fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([ID_B]))]),
      ]);
      expect(await h.run()).toMatchObject({ status: 'failed', reason: 'invalid_evidence' });
    });

    it('evidence is required, except for no_issue_found', async () => {
      const none = harness([
        fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([], 'no_issue_found'))]),
      ]);
      expect((await none.run()).status).toBe('completed');

      const empty = harness([
        fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([], 'receiver_down'))]),
        fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([], 'receiver_down'))]),
      ]);
      expect(await empty.run()).toMatchObject({ status: 'failed', reason: 'invalid_evidence' });
    });
  });

  it('no tool call: one reminder to call submit_diagnosis, then the run fails', async () => {
    const h = harness([
      fakeTurn([fakeText('I think it is down.')]),
      fakeTurn([fakeText('Really.')]),
    ]);
    expect(await h.run()).toMatchObject({ status: 'failed', reason: 'no_diagnosis' });
    const reminder = h.llm.requests[1]?.messages.at(-1);
    expect(reminder?.role).toBe('user');
    expect(JSON.stringify(reminder)).toContain('submit_diagnosis');
  });

  describe('tool errors', () => {
    it('a ToolError is shown to the model as an error result with its code', async () => {
      const h = harness([
        fakeTurn([fakeToolCall('missing', {})]),
        fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([], 'no_issue_found'))]),
      ]);
      await h.run();
      expect(lastToolResults(h.llm.requests[1])[0]).toMatchObject({
        isError: true,
        content: expect.stringContaining('not_found'),
      });
    });

    it('an unexpected error does not leak internals to the model', async () => {
      const h = harness([
        fakeTurn([fakeToolCall('broken', {})]),
        fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([], 'no_issue_found'))]),
      ]);
      await h.run();
      const result = JSON.stringify(lastToolResults(h.llm.requests[1]));
      expect(result).toContain('tool_failed');
      expect(result).not.toMatch(/hunter2|10\.0\.0\.5/);
    });
  });

  describe('provider errors', () => {
    it('retryable errors are retried up to twice', async () => {
      const h = harness([
        new LlmError('overloaded', true),
        new LlmError('overloaded', true),
        fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([], 'no_issue_found'))]),
      ]);
      expect((await h.run()).status).toBe('completed');
      expect(h.llm.requests).toHaveLength(3);
    });

    it('a third retryable failure ends the run as failed', async () => {
      const h = harness([
        new LlmError('overloaded', true),
        new LlmError('overloaded', true),
        new LlmError('overloaded', true),
      ]);
      expect(await h.run()).toMatchObject({ status: 'failed', reason: 'provider_error' });
    });

    it('a non-retryable error fails at once', async () => {
      const h = harness([new LlmError('invalid model', false)]);
      expect(await h.run()).toMatchObject({ status: 'failed', reason: 'provider_error' });
      expect(h.llm.requests).toHaveLength(1);
    });

    it('a refusal ends the run as failed', async () => {
      const h = harness([{ ...fakeTurn([fakeText('')]), stopReason: 'refusal' as const }]);
      expect(await h.run()).toMatchObject({ status: 'failed', reason: 'refusal' });
    });
  });

  it('the conversation is append-only, and system prompt and tools never change within a run', async () => {
    const opaque = { thinking: 'signed-block' };
    const h = harness([
      { ...fakeTurn([fakeToolCall('lookup', { id: ID_A })]), providerContent: opaque },
      fakeTurn([fakeToolCall('lookup', { id: ID_A })]),
      fakeTurn([fakeToolCall('submit_diagnosis', diagnosis([ID_A]))]),
    ]);
    await h.run();
    const [first, second, third] = h.llm.requests;
    if (!first || !second || !third) throw new Error('expected 3 requests');
    expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
    expect(third.messages.slice(0, second.messages.length)).toEqual(second.messages);
    // The provider's own blocks are kept with the assistant turn, to be replayed unchanged.
    expect(second.messages[1]).toMatchObject({ role: 'assistant', providerContent: opaque });
    expect(new Set(h.llm.requests.map((r) => r.system)).size).toBe(1);
    expect(new Set(h.llm.requests.map((r) => JSON.stringify(r.tools))).size).toBe(1);
  });
});
