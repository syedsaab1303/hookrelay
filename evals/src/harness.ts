import {
  FakeLlmClient,
  fakeToolCall,
  fakeTurn,
  query,
  type LlmClient,
  type LlmRequest,
  type Pool,
  type Redis,
} from '@hookrelay/core';
import {
  AGENT_SYSTEM_PROMPT,
  AGENT_TOOLS,
  goalMessage,
  runAgentLoop,
  type AgentLimits,
  type StepRecord,
} from '@hookrelay/api/agent';
import { resolvePlaceholders, type Scenario } from './scenario';
import { scoreRun, type ScenarioScore } from './score';
import { seedScenario } from './seed';

/**
 * Runs one scenario through the REAL agent loop and tools against a seeded database:
 *  - fake mode: the model is the scenario's scripted policy (FakeLlmClient). This tests the harness,
 *    the tools, the guardrails and the scoring. It says nothing about how good a model is.
 *  - live mode: a real model (AnthropicLlmClient). This is the model-quality measurement.
 */

export const EVAL_LIMITS: AgentLimits = {
  maxSteps: 8,
  wallTimeMs: 90_000,
  tokenBudget: 150_000,
  maxProviderRetries: 2,
  maxTokensPerTurn: 8_192,
};

/** Wraps a client and keeps a copy of everything sent to the model (for the leak check). */
class Recording implements LlmClient {
  readonly sent: string[] = [];
  constructor(private readonly inner: LlmClient) {}
  get provider() {
    return this.inner.provider;
  }
  get model() {
    return this.inner.model;
  }
  complete(request: LlmRequest) {
    const { signal: _signal, ...visible } = request;
    this.sent.push(JSON.stringify(visible));
    return this.inner.complete(request);
  }
}

export async function runScenario(
  scenario: Scenario,
  deps: { pool: Pool; redis: Redis; llm: LlmClient | 'fake'; limits?: AgentLimits },
): Promise<ScenarioScore> {
  const seeded = await seedScenario(deps.pool, deps.redis, scenario);
  const steps: StepRecord[] = [];
  const latestResult: Record<string, unknown> = {};

  const policy = () =>
    new FakeLlmClient(
      scenario.fake_policy.map(
        (turn) => () =>
          fakeTurn(
            turn.map((call) =>
              fakeToolCall(
                call.tool,
                resolvePlaceholders(call.args, { seed: seeded.refs, result: latestResult }),
              ),
            ),
          ),
      ),
      'scripted-policy',
    );
  const llm = new Recording(deps.llm === 'fake' ? policy() : deps.llm);

  const endpointId = scenario.run_endpoint === 'main' ? (seeded.refs['endpoint_id'] ?? null) : null;
  const goal = resolvePlaceholders(scenario.goal, { seed: seeded.refs, result: {} });
  const started = Date.now();
  const outcome = await runAgentLoop(
    {
      llm,
      tools: AGENT_TOOLS,
      ctx: {
        tenant: seeded.scope,
        redis: deps.redis,
        runId: seeded.runId,
        endpointId,
        seen: new Set(),
      },
      recorder: {
        async record(step) {
          steps.push(step);
          if (step.kind === 'tool_result' && step.name && step.output !== undefined) {
            latestResult[step.name] = step.output;
          }
        },
      },
      limits: deps.limits ?? EVAL_LIMITS,
      systemPrompt: AGENT_SYSTEM_PROMPT,
    },
    goalMessage(goal, endpointId),
  );
  const latencyMs = Date.now() - started;

  const actions = await query<{ tool: string; args: Record<string, unknown> }>(
    deps.pool,
    'SELECT tool, args FROM agent_actions WHERE run_id = $1 ORDER BY proposed_at',
    [seeded.runId],
  );
  await query(deps.pool, `UPDATE agent_runs SET status = $2, finished_at = now() WHERE id = $1`, [
    seeded.runId,
    outcome.status === 'completed' ? 'completed' : outcome.status,
  ]);

  return scoreRun(
    scenario,
    seeded.refs,
    {
      status: outcome.status,
      reason: outcome.status === 'completed' ? null : outcome.reason,
      category: outcome.status === 'completed' ? outcome.diagnosis.category : null,
      toolsCalled: steps.filter((s) => s.kind === 'tool_call').map((s) => s.name ?? ''),
      actions,
      steps: outcome.steps,
      inputTokens: outcome.usage.inputTokens,
      outputTokens: outcome.usage.outputTokens,
      latencyMs,
      guardrails: steps.filter((s) => s.kind === 'guardrail').map((s) => s.name ?? ''),
      guardrailDetails: steps
        .filter((s) => s.kind === 'guardrail')
        .map((s) => ({ name: s.name ?? '', detail: s.input ?? null })),
      sentToModel: llm.sent.join('\n'),
    },
    seeded.secrets,
  );
}
