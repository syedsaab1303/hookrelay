import {
  backoffDelayMs,
  LlmError,
  type LlmClient,
  type LlmMessage,
  type LlmResponse,
  type LlmToolCall,
  type LlmToolResult,
  type LlmUsage,
  type Random,
  type RetryPolicy,
} from '@hookrelay/core';
import {
  SUBMIT_DIAGNOSIS,
  ToolError,
  toolSpecs,
  type AgentTool,
  type Diagnosis,
  type ToolContext,
} from './tools';

/**
 * The agent loop (BUILD_SPEC 7.3, [HAND]). Tests: apps/api/test/agent-loop.test.ts (scripted model).
 *
 * Tool calling in one sentence: the model never runs anything; it answers with "please call tool X
 * with these arguments", THIS code checks and runs the call, and sends the result back as the next
 * message. So every safety rule lives here, in code we control:
 *   - hard limits: model turns, wall time, tokens;
 *   - guardrails: unknown tool or invalid arguments become an error result, never an execution;
 *   - evidence validation: a diagnosis may only cite ids that a tool really returned in this run;
 *   - the tenant is in ToolContext (from the caller's API key); the model cannot choose it.
 */

export interface AgentLimits {
  /** Model turns (one provider call each). BUILD_SPEC: 8. */
  maxSteps: number;
  /** For the whole run. BUILD_SPEC: 60 s. */
  wallTimeMs: number;
  /** Input + output tokens for the whole run. */
  tokenBudget: number;
  /** Extra tries after a retryable provider error. BUILD_SPEC: 2. */
  maxProviderRetries: number;
  maxTokensPerTurn: number;
}

/** One row of the audit trail (agent_steps). */
export interface StepRecord {
  kind: 'llm' | 'tool_call' | 'tool_result' | 'guardrail';
  name: string | null;
  input?: unknown;
  output?: unknown;
  error?: string | null;
  latencyMs?: number | null;
}

export interface RunRecorder {
  record(step: StepRecord): Promise<void>;
}

export interface LoopDeps {
  llm: LlmClient;
  tools: readonly AgentTool[];
  ctx: ToolContext;
  recorder: RunRecorder;
  limits: AgentLimits;
  systemPrompt: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: Random;
}

export type LimitReason = 'max_steps' | 'wall_time' | 'token_budget';
export type FailReason = 'provider_error' | 'refusal' | 'no_diagnosis' | 'invalid_evidence';

/** What we can still say when a run stops without a diagnosis. */
export interface PartialDiagnosis {
  partial: true;
  reason: LimitReason | FailReason;
  last_model_text: string | null;
  tools_called: string[];
  evidence_seen: string[];
}

export type LoopOutcome =
  | { status: 'completed'; diagnosis: Diagnosis; usage: LlmUsage; steps: number }
  | {
      status: 'step_limit';
      reason: LimitReason;
      partial: PartialDiagnosis;
      usage: LlmUsage;
      steps: number;
    }
  | {
      status: 'failed';
      reason: FailReason;
      partial: PartialDiagnosis;
      usage: LlmUsage;
      steps: number;
    };

/** Backoff between provider retries (equal jitter, like webhook retries). */
const PROVIDER_RETRY: RetryPolicy = { baseMs: 1_000, capMs: 8_000, maxAttempts: 3 };
/** A single turn with more tool calls than this gets the rest refused. */
const MAX_CALLS_PER_TURN = 10;
/** A tool result longer than this is cut before it goes to the model (tools are bounded anyway). */
const MAX_RESULT_CHARS = 8_000;

const REMINDER =
  'You answered without calling a tool. Finish now: call submit_diagnosis with your best diagnosis ' +
  '(category, summary, evidence ids from your tool results, confidence, recommended_next_steps).';

export async function runAgentLoop(deps: LoopDeps, goal: string): Promise<LoopOutcome> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = deps.random ?? Math.random;
  const deadline = now() + deps.limits.wallTimeMs;

  // Built ONCE: the same system prompt and tools array on every request of the run. Providers check
  // that the conversation prefix is unchanged (cached prompt, replayed thinking blocks).
  const tools = new Map(deps.tools.map((t) => [t.name, t]));
  const specs = toolSpecs(deps.tools);
  // Append-only conversation: we only ever push, never edit an earlier message.
  const messages: LlmMessage[] = [{ role: 'user', content: [{ type: 'text', text: goal }] }];

  const usage: LlmUsage = { inputTokens: 0, outputTokens: 0 };
  const toolsCalled: string[] = [];
  let lastText: string | null = null;
  let turns = 0;
  let reminded = false;
  let evidenceRetried = false;

  const partial = (reason: LimitReason | FailReason): PartialDiagnosis => ({
    partial: true,
    reason,
    last_model_text: lastText,
    tools_called: [...toolsCalled],
    evidence_seen: [...deps.ctx.seen].slice(0, 20),
  });
  const guardrail = (name: string, input: unknown) =>
    deps.recorder.record({ kind: 'guardrail', name, input });

  async function stop(reason: LimitReason): Promise<LoopOutcome> {
    await guardrail('step_limit', { reason, turns, tokens: usage });
    return { status: 'step_limit', reason, partial: partial(reason), usage, steps: turns };
  }
  async function fail(reason: FailReason): Promise<LoopOutcome> {
    await guardrail('run_failed', { reason });
    return { status: 'failed', reason, partial: partial(reason), usage, steps: turns };
  }

  /** One model turn, retried on retryable provider errors; aborted at the wall-time deadline. */
  async function completeTurn(): Promise<LlmResponse | 'wall_time' | 'provider_error'> {
    for (let attempt = 0; ; attempt++) {
      const remaining = deadline - now();
      if (remaining <= 0) return 'wall_time';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remaining);
      const started = now();
      try {
        const reply = await deps.llm.complete({
          system: deps.systemPrompt,
          messages,
          tools: specs,
          maxTokens: deps.limits.maxTokensPerTurn,
          signal: controller.signal,
        });
        await deps.recorder.record({
          kind: 'llm',
          name: deps.llm.model,
          input: { messages: messages.length },
          output: { blocks: reply.blocks, stop_reason: reply.stopReason, usage: reply.usage },
          latencyMs: now() - started,
        });
        return reply;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await deps.recorder.record({
          kind: 'llm',
          name: deps.llm.model,
          error: message,
          latencyMs: now() - started,
        });
        if (controller.signal.aborted) return 'wall_time';
        const retryable = err instanceof LlmError && err.retryable;
        if (!retryable || attempt >= deps.limits.maxProviderRetries) return 'provider_error';
        const delay = backoffDelayMs(attempt + 1, PROVIDER_RETRY, random);
        if (now() + delay >= deadline) return 'wall_time';
        await sleep(delay);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  for (;;) {
    // 1. Limits, checked before EVERY model call. Exceeding one ends the run: never an endless loop.
    if (turns >= deps.limits.maxSteps) return stop('max_steps');
    if (now() >= deadline) return stop('wall_time');
    if (usage.inputTokens + usage.outputTokens >= deps.limits.tokenBudget)
      return stop('token_budget');

    // 2. One model turn.
    turns += 1;
    const reply = await completeTurn();
    if (reply === 'wall_time') return stop('wall_time');
    if (reply === 'provider_error') return fail('provider_error');
    usage.inputTokens += reply.usage.inputTokens;
    usage.outputTokens += reply.usage.outputTokens;
    // The provider's own blocks travel with the turn, so they are replayed exactly as received.
    messages.push({
      role: 'assistant',
      content: reply.blocks,
      providerContent: reply.providerContent,
    });
    const text = reply.blocks
      .flatMap((b) => (b.type === 'text' ? [b.text] : []))
      .join('\n')
      .trim();
    if (text) lastText = text.slice(0, 1_000);
    if (reply.stopReason === 'refusal') return fail('refusal');

    // 3. No tool call: remind the model once that it must finish with submit_diagnosis.
    const calls = reply.blocks.filter((b): b is LlmToolCall => b.type === 'tool_call');
    if (calls.length === 0) {
      if (reminded) return fail('no_diagnosis');
      reminded = true;
      await guardrail('no_tool_call', { stop_reason: reply.stopReason });
      messages.push({ role: 'user', content: [{ type: 'text', text: REMINDER }] });
      continue;
    }

    // 4. Run the calls. Read and propose calls first, submit_diagnosis last, so a turn that proposes
    //    an action AND finishes still stores the proposal.
    const ordered = [
      ...calls.filter((c) => c.name !== SUBMIT_DIAGNOSIS),
      ...calls.filter((c) => c.name === SUBMIT_DIAGNOSIS),
    ];
    const results: LlmToolResult[] = [];
    let diagnosis: Diagnosis | null = null;

    for (const [i, call] of ordered.entries()) {
      if (diagnosis) break; // finished: later calls of this turn are not run
      if (i >= MAX_CALLS_PER_TURN) {
        await guardrail('too_many_calls', { tool: call.name });
        results.push(
          errorResult(call, 'too_many_calls', `At most ${MAX_CALLS_PER_TURN} tool calls per turn.`),
        );
        continue;
      }
      toolsCalled.push(call.name);
      await deps.recorder.record({ kind: 'tool_call', name: call.name, input: call.input });

      // 4a. Guardrail: only tools we defined.
      const tool = tools.get(call.name);
      if (!tool) {
        await guardrail('unknown_tool', { tool: call.name });
        results.push(
          errorResult(
            call,
            'unknown_tool',
            `There is no tool named "${call.name}". Use only the tools you were given.`,
          ),
        );
        continue;
      }
      // 4b. Guardrail: arguments must match the tool's strict schema (no extra fields, ids are uuids).
      const checked = tool.validate(call.input);
      if (!checked.ok) {
        await guardrail('invalid_args', { tool: call.name, issues: checked.issues });
        results.push(errorResult(call, 'invalid_args', checked.issues.join('; ')));
        continue;
      }

      // 4c. The terminal tool: validate the evidence against what tools really returned.
      if (tool.kind === 'terminal') {
        const submitted = checked.args as Diagnosis; // validated by diagnosisSchema just above
        const problem = evidenceProblem(submitted, deps.ctx.seen);
        if (problem) {
          await guardrail('invalid_evidence', {
            unknown_ids: problem.unknownIds,
            message: problem.message,
          });
          if (evidenceRetried) return fail('invalid_evidence');
          evidenceRetried = true; // one chance to correct it
          results.push(errorResult(call, 'invalid_evidence', problem.message));
          continue;
        }
        await deps.recorder.record({ kind: 'tool_result', name: call.name, output: submitted });
        diagnosis = submitted;
        continue;
      }

      // 4d. A read or propose tool. The tenant is in deps.ctx, set by the server.
      const started = now();
      try {
        const output = await tool.run(deps.ctx, checked.args);
        await deps.recorder.record({
          kind: 'tool_result',
          name: call.name,
          output,
          latencyMs: now() - started,
        });
        results.push({
          type: 'tool_result',
          toolCallId: call.id,
          content: capped(JSON.stringify(output)),
        });
      } catch (err) {
        if (err instanceof ToolError) {
          await deps.recorder.record({
            kind: 'tool_result',
            name: call.name,
            error: err.code,
            latencyMs: now() - started,
          });
          results.push(errorResult(call, err.code, err.message));
        } else {
          // Internal details (SQL, hosts) go to the audit trail only, never to the model.
          const message = err instanceof Error ? err.message : String(err);
          await deps.recorder.record({
            kind: 'tool_result',
            name: call.name,
            error: `tool_failed: ${message}`,
            latencyMs: now() - started,
          });
          results.push(
            errorResult(
              call,
              'tool_failed',
              'The tool failed. Use another tool, or finish with what you have.',
            ),
          );
        }
      }
    }

    if (diagnosis) return { status: 'completed', diagnosis, usage, steps: turns };
    // 5. All results of the turn go back in ONE user message, answering every call by its id.
    messages.push({ role: 'user', content: results });
  }
}

function errorResult(call: LlmToolCall, code: string, message: string): LlmToolResult {
  return {
    type: 'tool_result',
    toolCallId: call.id,
    content: JSON.stringify({ error: code, message }),
    isError: true,
  };
}

function capped(json: string): string {
  return json.length <= MAX_RESULT_CHARS
    ? json
    : JSON.stringify({ truncated: true, preview: json.slice(0, MAX_RESULT_CHARS) });
}

/**
 * Anti-hallucination: every evidence id must have appeared in a tool result of THIS run (ctx.seen).
 * A diagnosis also needs at least one evidence item, except "no_issue_found".
 */
function evidenceProblem(
  diagnosis: Diagnosis,
  seen: ReadonlySet<string>,
): { unknownIds: string[]; message: string } | null {
  if (diagnosis.evidence.length === 0 && diagnosis.category !== 'no_issue_found') {
    return {
      unknownIds: [],
      message:
        'Give at least one evidence item (an endpoint or delivery id from your tool results).',
    };
  }
  const unknownIds = diagnosis.evidence.map((e) => e.id).filter((id) => !seen.has(id));
  if (unknownIds.length === 0) return null;
  return {
    unknownIds,
    message:
      `These evidence ids did not appear in any tool result of this investigation: ${unknownIds.join(', ')}. ` +
      'Cite only ids that tools returned, then call submit_diagnosis again.',
  };
}
