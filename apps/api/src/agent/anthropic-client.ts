import Anthropic from '@anthropic-ai/sdk';
import {
  LlmError,
  type LlmBlock,
  type LlmClient,
  type LlmMessage,
  type LlmRequest,
  type LlmResponse,
  type LlmStopReason,
} from '@hookrelay/core';

/**
 * The real model behind the LlmClient interface (BUILD_SPEC 7.5): Anthropic's Messages API with
 * client-defined tools. Model and key come from config (LLM_MODEL, LLM_API_KEY), never from code.
 *
 * Request rules for current Claude models:
 * - tool_choice "auto" (forcing a tool is rejected by some models); the prompt says when to finish;
 * - no temperature / top_p / top_k (rejected by current models), no assistant prefill;
 * - the conversation is append-only and each assistant turn is replayed EXACTLY as returned
 *   (providerContent), including thinking blocks, whose signatures bind them to the conversation;
 * - one top-level cache breakpoint: the frozen system prompt and tools are cached across turns.
 */

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface AnthropicLlmOptions {
  apiKey: string;
  model: string;
  /** Empty = the model's default effort. */
  effort?: Effort | '';
  /** Tests inject a fake fetch; production uses the global one. */
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

export class AnthropicLlmClient implements LlmClient {
  readonly provider = 'anthropic';
  readonly model: string;
  private readonly client: Anthropic;
  private readonly effort: Effort | '';

  constructor(options: AnthropicLlmOptions) {
    this.model = options.model;
    this.effort = options.effort ?? '';
    this.client = new Anthropic({
      apiKey: options.apiKey,
      // The agent loop retries (at most twice, with backoff, within its wall time): no second layer here.
      maxRetries: 0,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    let response: Anthropic.Message;
    try {
      response = await this.client.messages.create(
        {
          model: this.model,
          max_tokens: request.maxTokens,
          system: request.system,
          tools: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
          })),
          tool_choice: { type: 'auto' },
          messages: request.messages.map(toParam),
          cache_control: { type: 'ephemeral' },
          ...(this.effort ? { output_config: { effort: this.effort } } : {}),
        },
        request.signal ? { signal: request.signal } : undefined,
      );
    } catch (err) {
      throw toLlmError(err);
    }

    const blocks: LlmBlock[] = [];
    for (const block of response.content) {
      if (block.type === 'text') blocks.push({ type: 'text', text: block.text });
      else if (block.type === 'tool_use') {
        blocks.push({ type: 'tool_call', id: block.id, name: block.name, input: block.input });
      }
      // thinking / redacted_thinking: not shown to our code, but kept in providerContent for replay.
    }
    const usage = response.usage;
    return {
      blocks,
      stopReason: stopReason(response.stop_reason),
      usage: {
        inputTokens:
          usage.input_tokens +
          (usage.cache_read_input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0),
        outputTokens: usage.output_tokens,
      },
      providerContent: response.content,
    };
  }
}

function toParam(message: LlmMessage): Anthropic.MessageParam {
  if (message.role === 'assistant') {
    // Our own turn as the API returned it. Without it (only in tests), rebuild from our blocks.
    const content = Array.isArray(message.providerContent)
      ? (message.providerContent as Anthropic.ContentBlockParam[])
      : message.content.map((block): Anthropic.ContentBlockParam =>
          block.type === 'text'
            ? { type: 'text', text: block.text }
            : { type: 'tool_use', id: block.id, name: block.name, input: block.input },
        );
    return { role: 'assistant', content };
  }
  return {
    role: 'user',
    content: message.content.map((part): Anthropic.ContentBlockParam =>
      part.type === 'text'
        ? { type: 'text', text: part.text }
        : {
            type: 'tool_result',
            tool_use_id: part.toolCallId,
            content: part.content,
            ...(part.isError ? { is_error: true } : {}),
          },
    ),
  };
}

function stopReason(reason: Anthropic.Message['stop_reason']): LlmStopReason {
  switch (reason) {
    case 'end_turn':
    case 'tool_use':
    case 'max_tokens':
    case 'refusal':
      return reason;
    default:
      return 'other';
  }
}

/** Provider errors, most specific first: what is worth retrying, and what never will work. */
function toLlmError(err: unknown): LlmError {
  if (err instanceof Anthropic.APIUserAbortError) return new LlmError('request aborted', false);
  if (err instanceof Anthropic.APIConnectionError)
    return new LlmError(`connection error: ${err.message}`, true);
  if (err instanceof Anthropic.RateLimitError) return new LlmError('rate limited (429)', true);
  if (err instanceof Anthropic.InternalServerError)
    return new LlmError(`provider error (${err.status})`, true);
  if (err instanceof Anthropic.RequestTimeoutError || err instanceof Anthropic.ConflictError) {
    return new LlmError(`provider error (${err.status})`, true);
  }
  if (err instanceof Anthropic.APIError) {
    // 400 bad request, 401/403 key or permission, 404 unknown model, 413 too large: retrying won't help.
    return new LlmError(
      `provider rejected the request (${err.status ?? 'no status'}): ${err.message}`,
      false,
    );
  }
  return new LlmError(err instanceof Error ? err.message : String(err), false);
}
