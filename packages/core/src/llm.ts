import { randomUUID } from 'node:crypto';

/**
 * The agent talks to a language model only through this interface (BUILD_SPEC 7.5), so the loop, its
 * limits and its guardrails are tested with a scripted FakeLlmClient, and the real provider
 * (Anthropic, in apps/api) is one small adapter. Nothing here knows about HTTP or a vendor SDK.
 */

export interface LlmTextBlock {
  type: 'text';
  text: string;
}

/** The model asks us to run a tool. `input` is untrusted JSON: always validate it before use. */
export interface LlmToolCall {
  type: 'tool_call';
  id: string;
  name: string;
  input: unknown;
}

export type LlmBlock = LlmTextBlock | LlmToolCall;

/** Our answer to one tool call, sent back in the next user message. */
export interface LlmToolResult {
  type: 'tool_result';
  toolCallId: string;
  /** JSON text. */
  content: string;
  isError?: boolean;
}

export type LlmMessage =
  | { role: 'user'; content: (LlmTextBlock | LlmToolResult)[] }
  | {
      role: 'assistant';
      content: LlmBlock[];
      /**
       * The provider's own blocks for this turn, replayed unchanged on the next request. Some models
       * return blocks we do not model (thinking with a signature) that must come back byte-identical,
       * or the provider rejects or drops them. Only the adapter that produced it reads it.
       */
      providerContent?: unknown;
    };

export interface LlmToolSpec {
  name: string;
  /** Says WHEN to call the tool, not only what it does: models decide from this text. */
  description: string;
  /** JSON Schema of the input object. */
  inputSchema: Record<string, unknown>;
}

export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  tools: LlmToolSpec[];
  maxTokens: number;
  /** Aborts the provider call (the agent's wall-time limit). */
  signal?: AbortSignal;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
}

export type LlmStopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';

export interface LlmResponse {
  blocks: LlmBlock[];
  usage: LlmUsage;
  stopReason: LlmStopReason;
  /** See LlmMessage.providerContent: the loop stores it with the assistant turn and sends it back. */
  providerContent?: unknown;
}

export interface LlmClient {
  /** e.g. "anthropic", "fake". Stored on the run (agent_runs.llm_provider). */
  readonly provider: string;
  readonly model: string;
  complete(request: LlmRequest): Promise<LlmResponse>;
}

/**
 * A provider failure. `retryable` = worth trying again after a pause (rate limit, overload, 5xx,
 * network); not retryable = the request itself is wrong (bad request, auth, unknown model).
 */
export class LlmError extends Error {
  override readonly name = 'LlmError';

  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

// ---------- FakeLlmClient: a scripted "model" for tests and `pnpm eval` ----------

/** One scripted turn: a fixed response, a function of the request (a policy), or a thrown error. */
export type FakeStep =
  LlmResponse | Error | ((request: LlmRequest) => LlmResponse | Promise<LlmResponse>);

/**
 * Answers with the scripted steps in order and records every request it received. It measures
 * nothing about model quality: it lets tests drive the loop into exact situations (a step limit, an
 * unknown tool, invalid evidence, a provider error) and check what the harness does.
 */
export class FakeLlmClient implements LlmClient {
  readonly provider = 'fake';
  readonly requests: LlmRequest[] = [];
  private next = 0;

  constructor(
    private readonly script: readonly FakeStep[],
    readonly model = 'scripted',
  ) {}

  async complete(request: LlmRequest): Promise<LlmResponse> {
    // Keep a snapshot: the loop appends to its messages array after this call returns.
    this.requests.push({ ...request, messages: [...request.messages] });
    const step = this.script[this.next];
    this.next += 1;
    if (step === undefined) {
      throw new Error(`FakeLlmClient: script exhausted after ${this.script.length} turns`);
    }
    if (step instanceof Error) throw step;
    return typeof step === 'function' ? step(request) : step;
  }
}

export function fakeText(text: string): LlmTextBlock {
  return { type: 'text', text };
}

export function fakeToolCall(name: string, input: unknown): LlmToolCall {
  return { type: 'tool_call', id: `call_${randomUUID()}`, name, input };
}

/** A turn: tool_use if it has tool calls, end_turn otherwise. Default usage 100 in / 50 out. */
export function fakeTurn(
  blocks: LlmBlock[],
  usage: LlmUsage = { inputTokens: 100, outputTokens: 50 },
): LlmResponse {
  return {
    blocks,
    usage,
    stopReason: blocks.some((b) => b.type === 'tool_call') ? 'tool_use' : 'end_turn',
  };
}
