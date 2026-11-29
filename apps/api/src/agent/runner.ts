import type {
  ApiMetrics,
  LlmClient,
  LlmUsage,
  Logger,
  Pool,
  Redis,
  TenantScope,
} from '@hookrelay/core';
import { actorOf, type AuthContext } from '../auth';
import { HttpError, notFound } from '../errors';
import { writeAudit } from '../services/audit';
import { getEndpoint } from '../services/endpoints';
import { runAgentLoop, type AgentLimits, type LoopOutcome } from './loop';
import { AGENT_SYSTEM_PROMPT, DEFAULT_GOAL, goalMessage } from './prompt';
import {
  createRun,
  failStaleRuns,
  finishRun,
  pendingActionCount,
  runsStartedInLastHour,
  stepRecorder,
} from './store';
import { AGENT_TOOLS, type AgentTool } from './tools';

/**
 * Starts agent runs and executes them in the background inside the API process (BUILD_SPEC 4.3:
 * "agent-runner may live inside api"). POST /v1/agent/runs answers 202 at once; the dashboard polls.
 */

export interface AgentServiceOptions {
  /** null = no LLM configured: starting a run answers 503. */
  llm: LlmClient | null;
  limits: AgentLimits;
  runsPerHour: number;
  tools?: readonly AgentTool[];
  systemPrompt?: string;
}

export interface AgentConfigView {
  llm_configured: boolean;
  provider: string | null;
  model: string | null;
  limits: { max_steps: number; wall_time_ms: number; token_budget: number; runs_per_hour: number };
}

export class AgentService {
  private readonly active = new Set<Promise<void>>();

  constructor(
    private readonly deps: { pool: Pool; redis: Redis; logger: Logger; metrics?: ApiMetrics },
    private readonly options: AgentServiceOptions,
  ) {}

  config(): AgentConfigView {
    const { llm, limits, runsPerHour } = this.options;
    return {
      llm_configured: llm !== null,
      provider: llm?.provider ?? null,
      model: llm?.model ?? null,
      limits: {
        max_steps: limits.maxSteps,
        wall_time_ms: limits.wallTimeMs,
        token_budget: limits.tokenBudget,
        runs_per_hour: runsPerHour,
      },
    };
  }

  async start(
    auth: AuthContext,
    body: { endpoint_id?: string | undefined; goal?: string | undefined },
  ): Promise<{ run_id: string; status: 'running' }> {
    const llm = this.options.llm;
    if (!llm) {
      throw new HttpError(
        503,
        'llm_not_configured',
        'The AI agent is not configured on this server (LLM_API_KEY and LLM_MODEL are not set).',
      );
    }
    const scope = auth.tenant;
    const endpointId = body.endpoint_id ?? null;
    if (endpointId && !(await getEndpoint(scope, endpointId))) throw notFound('Endpoint');

    // A run that outlived its wall time by a margin belongs to a process that died: close it.
    await failStaleRuns(scope, this.options.limits.wallTimeMs + 30_000);
    // Soft limit (two requests at once may both pass); the one-running-run limit below is hard.
    if ((await runsStartedInLastHour(scope)) >= this.options.runsPerHour) {
      throw new HttpError(
        429,
        'agent_rate_limited',
        `At most ${this.options.runsPerHour} agent runs per hour for this account.`,
      );
    }

    const goal = body.goal ?? DEFAULT_GOAL;
    const runId = await createRun(scope, {
      createdByKeyId: auth.keyId,
      endpointId,
      goal,
      provider: llm.provider,
      model: llm.model,
    });
    await writeAudit(scope, actorOf(auth), {
      action: 'agent.run.start',
      targetType: 'agent_run',
      targetId: runId,
      details: { endpoint_id: endpointId },
    });

    const task = this.execute(llm, scope, runId, endpointId, goalMessage(goal, endpointId)).finally(
      () => {
        this.active.delete(task);
      },
    );
    this.active.add(task);
    return { run_id: runId, status: 'running' };
  }

  /** Waits for runs in progress (graceful shutdown, tests). */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.active]);
  }

  private async execute(
    llm: LlmClient,
    scope: TenantScope,
    runId: string,
    endpointId: string | null,
    goal: string,
  ): Promise<void> {
    try {
      const outcome = await runAgentLoop(
        {
          llm,
          tools: this.options.tools ?? AGENT_TOOLS,
          // The tenant comes from the caller's API key, never from the model.
          ctx: { tenant: scope, redis: this.deps.redis, runId, endpointId, seen: new Set() },
          recorder: stepRecorder(scope, runId),
          limits: this.options.limits,
          systemPrompt: this.options.systemPrompt ?? AGENT_SYSTEM_PROMPT,
        },
        goal,
      );
      const result = await this.toResult(scope, runId, outcome, llm);
      // Counted before the row is written, so anyone who sees the finished run also sees the count.
      this.observe(result.status, result.usage);
      await finishRun(scope, runId, result);
      this.deps.logger.info(
        { run_id: runId, status: outcome.status, steps: outcome.steps, usage: outcome.usage },
        'agent run finished',
      );
    } catch (err) {
      this.deps.logger.error({ err, run_id: runId }, 'agent run crashed');
      this.observe('failed', { inputTokens: 0, outputTokens: 0 });
      await finishRun(scope, runId, {
        status: 'failed',
        diagnosis: null,
        error: 'internal_error',
        usage: { inputTokens: 0, outputTokens: 0 },
      }).catch(() => {});
    }
  }

  private observe(status: string, usage: LlmUsage): void {
    const metrics = this.deps.metrics;
    if (!metrics) return;
    metrics.agentRuns.inc({ status });
    metrics.llmTokens.inc({ direction: 'input' }, usage.inputTokens);
    metrics.llmTokens.inc({ direction: 'output' }, usage.outputTokens);
  }

  private async toResult(scope: TenantScope, runId: string, outcome: LoopOutcome, llm: LlmClient) {
    if (outcome.status === 'completed') {
      const pending = await pendingActionCount(scope, runId);
      return {
        // Proposals waiting for a human keep the run open until they are decided (or expire).
        status: pending > 0 ? ('awaiting_approval' as const) : ('completed' as const),
        diagnosis: { ...outcome.diagnosis, diagnosed_by: 'llm', model: llm.model },
        error: null,
        usage: outcome.usage,
      };
    }
    return {
      status: outcome.status,
      diagnosis: { ...outcome.partial },
      error: outcome.reason,
      usage: outcome.usage,
    };
  }
}
