import { describe, expect, it } from '@jest/globals';
import { LlmError, type LlmRequest } from '@hookrelay/core';
import { AnthropicLlmClient } from '../src/agent/anthropic-client';

/**
 * The Anthropic adapter with a fake `fetch`: no network, no key, no cost. Checks the request we send
 * and how the response is mapped back to the provider-neutral LlmClient shapes.
 */

interface Captured {
  url: string;
  body: Record<string, unknown>;
}

function client(reply: { status: number; body: unknown }, captured: Captured[] = []) {
  return new AnthropicLlmClient({
    apiKey: 'sk-test-not-a-real-key',
    model: 'claude-haiku-5-5',
    effort: 'medium',
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url: input instanceof Request ? input.url : input.toString(),
        body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
          string,
          unknown
        >,
      });
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'content-type': 'application/json', 'request-id': 'req_test' },
      });
    },
  });
}

const thinking = { type: 'thinking', thinking: '', signature: 'sig-abc' };

const request: LlmRequest = {
  system: 'You are a test agent.',
  tools: [
    {
      name: 'get_endpoint_config',
      description: 'Get config.',
      inputSchema: {
        type: 'object',
        properties: { endpoint_id: { type: 'string' } },
        required: ['endpoint_id'],
      },
    },
  ],
  maxTokens: 4096,
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'Why is it failing?' }] },
    {
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          id: 'toolu_1',
          name: 'get_endpoint_config',
          input: { endpoint_id: 'e1' },
        },
      ],
      providerContent: [
        thinking,
        {
          type: 'tool_use',
          id: 'toolu_1',
          name: 'get_endpoint_config',
          input: { endpoint_id: 'e1' },
        },
      ],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'toolu_1',
          content: '{"error":"not_found"}',
          isError: true,
        },
      ],
    },
  ],
};

const okBody = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-5-5',
  content: [
    thinking,
    { type: 'text', text: 'Looking at the health next.' },
    { type: 'tool_use', id: 'toolu_2', name: 'get_endpoint_health', input: { endpoint_id: 'e1' } },
  ],
  stop_reason: 'tool_use',
  stop_sequence: null,
  usage: {
    input_tokens: 1200,
    output_tokens: 90,
    cache_read_input_tokens: 800,
    cache_creation_input_tokens: 0,
  },
};

describe('AnthropicLlmClient', () => {
  it('sends the frozen system prompt and tools, tool_choice auto, effort, no sampling parameters', async () => {
    const captured: Captured[] = [];
    await client({ status: 200, body: okBody }, captured).complete(request);

    const body = captured[0]?.body ?? {};
    expect(captured[0]?.url).toContain('/v1/messages');
    expect(body).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 4096,
      system: 'You are a test agent.',
      tool_choice: { type: 'auto' },
      output_config: { effort: 'medium' },
      cache_control: { type: 'ephemeral' },
      tools: [
        {
          name: 'get_endpoint_config',
          description: 'Get config.',
          input_schema: request.tools[0]?.inputSchema,
        },
      ],
    });
    for (const field of ['temperature', 'top_p', 'top_k', 'thinking'])
      expect(body).not.toHaveProperty(field);
  });

  it('replays the assistant turn exactly as the provider returned it (thinking block included)', async () => {
    const captured: Captured[] = [];
    await client({ status: 200, body: okBody }, captured).complete(request);
    const messages = captured[0]?.body['messages'] as { role: string; content: unknown }[];
    expect(messages[1]).toEqual({
      role: 'assistant',
      content:
        request.messages[1]?.role === 'assistant' ? request.messages[1].providerContent : null,
    });
    expect(messages[2]).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: '{"error":"not_found"}',
          is_error: true,
        },
      ],
    });
    // The conversation ends with a user turn: no assistant prefill.
    expect(messages.at(-1)?.role).toBe('user');
  });

  it('maps the response: text and tool calls as blocks, the raw content kept for replay', async () => {
    const reply = await client({ status: 200, body: okBody }).complete(request);
    expect(reply.blocks).toEqual([
      { type: 'text', text: 'Looking at the health next.' },
      {
        type: 'tool_call',
        id: 'toolu_2',
        name: 'get_endpoint_health',
        input: { endpoint_id: 'e1' },
      },
    ]);
    expect(reply.providerContent).toEqual(okBody.content);
    expect(reply.stopReason).toBe('tool_use');
    // Cached input counts too: the budget is about tokens processed.
    expect(reply.usage).toEqual({ inputTokens: 2000, outputTokens: 90 });
  });

  it('a refusal is reported as such', async () => {
    const reply = await client({
      status: 200,
      body: { ...okBody, content: [], stop_reason: 'refusal' },
    }).complete(request);
    expect(reply.stopReason).toBe('refusal');
  });

  it.each([
    [529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, true],
    [429, { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, true],
    [500, { type: 'error', error: { type: 'api_error', message: 'boom' } }, true],
    [400, { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } }, false],
    [401, { type: 'error', error: { type: 'authentication_error', message: 'bad key' } }, false],
    [404, { type: 'error', error: { type: 'not_found_error', message: 'model' } }, false],
  ])('HTTP %i becomes an LlmError, retryable = %s', async (status, body, retryable) => {
    await expect(client({ status, body }).complete(request)).rejects.toEqual(expect.any(LlmError));
    await expect(client({ status, body }).complete(request)).rejects.toMatchObject({ retryable });
  });

  it('the API key never appears in an error message', async () => {
    const err = await client({
      status: 401,
      body: { type: 'error', error: { type: 'authentication_error', message: 'x' } },
    })
      .complete(request)
      .catch((e: unknown) => e);
    expect(String((err as Error).message)).not.toContain('sk-test-not-a-real-key');
  });
});
