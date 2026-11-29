import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { AgentRunDetail } from '../src/api/types';
import { keyFor, me, mockApi, renderApp } from './helpers';

const RUN_ID = '66666666-6666-4666-8666-666666666666';
const ACTION_ID = '77777777-7777-4777-8777-777777777777';
const ENDPOINT_ID = '55555555-5555-4555-8555-555555555555';
const DELIVERY_ID = '33333333-3333-4333-8333-333333333333';

function run(overrides: Partial<AgentRunDetail> = {}): AgentRunDetail {
  const now = Date.now();
  return {
    id: RUN_ID,
    endpoint_id: ENDPOINT_ID,
    goal: 'Why is this endpoint failing?',
    status: 'awaiting_approval',
    category: 'endpoint_gone',
    llm_provider: 'anthropic',
    llm_model: 'claude-haiku-5-5',
    input_tokens: 4200,
    output_tokens: 600,
    error: null,
    started_at: new Date(now - 60_000).toISOString(),
    finished_at: new Date(now - 50_000).toISOString(),
    diagnosis: {
      category: 'endpoint_gone',
      summary: 'The URL answers 410 Gone.',
      evidence: [{ type: 'delivery', id: DELIVERY_ID, detail: 'answered 410' }],
      confidence: 'high',
      recommended_next_steps: ['Approve the pause.'],
      diagnosed_by: 'llm',
      model: 'claude-haiku-5-5',
    },
    steps: [
      {
        idx: 1,
        kind: 'llm',
        name: 'claude-haiku-5-5',
        input: { messages: 1 },
        output: null,
        error: null,
        latency_ms: 900,
        created_at: new Date(now - 59_000).toISOString(),
      },
    ],
    actions: [
      {
        id: ACTION_ID,
        run_id: RUN_ID,
        tool: 'propose_pause_endpoint',
        args: { endpoint_id: ENDPOINT_ID, reason: 'returns 410' },
        status: 'pending_approval',
        proposed_at: new Date(now - 50_000).toISOString(),
        expires_at: new Date(now + 29 * 60_000).toISOString(),
        decided_by_key_id: null,
        decided_at: null,
        decision_note: null,
        executed_at: null,
        result: null,
      },
    ],
    ...overrides,
  };
}

describe('AI agent screen', () => {
  it('an operator approves a proposal: confirm first, then POST /v1/agent/actions/:id/approve', async () => {
    const { calls } = mockApi({
      'GET /v1/me': { body: me('operator') },
      [`GET /v1/agent/runs/${RUN_ID}`]: { body: run() },
      [`POST /v1/agent/actions/${ACTION_ID}/approve`]: {
        body: { ...run().actions[0], status: 'executed', result: { status: 'paused' } },
      },
    });
    renderApp(`/agent/runs/${RUN_ID}`, { key: keyFor('operator') });
    const user = userEvent.setup();

    // The diagnosis and its evidence link to the delivery.
    expect(await screen.findByText('The URL answers 410 Gone.')).toBeTruthy();
    expect(
      screen
        .getByRole('link', { name: `delivery ${DELIVERY_ID.slice(0, 8)}` })
        .getAttribute('href'),
    ).toBe(`/deliveries/${DELIVERY_ID}`);

    await user.click(screen.getByRole('button', { name: 'Approve' }));
    const dialog = screen.getByRole('dialog');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Approve and run' }));

    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1));
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url).toBe(`/v1/agent/actions/${ACTION_ID}/approve`);
    expect(post?.headers['authorization']).toBe(`Bearer ${keyFor('operator')}`);
  });

  it('a viewer sees the proposal, but Approve and Reject are disabled', async () => {
    mockApi({
      'GET /v1/me': { body: me('viewer') },
      [`GET /v1/agent/runs/${RUN_ID}`]: { body: run() },
    });
    renderApp(`/agent/runs/${RUN_ID}`, { key: keyFor('viewer') });

    const approve = await screen.findByRole<HTMLButtonElement>('button', { name: 'Approve' });
    expect(approve.disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Reject' }).disabled).toBe(true);
    expect(screen.getByText(/can read but not approve/)).toBeTruthy();
  });

  it('without an LLM on the server, the page says so and cannot start a run', async () => {
    mockApi({
      'GET /v1/me': { body: me('viewer') },
      'GET /v1/agent/config': {
        body: {
          llm_configured: false,
          provider: null,
          model: null,
          limits: { max_steps: 8, wall_time_ms: 60_000, token_budget: 150_000, runs_per_hour: 10 },
        },
      },
      'GET /v1/agent/runs': { body: { data: [], next_cursor: null } },
      'GET /v1/endpoints': { body: { data: [], next_cursor: null } },
    });
    renderApp('/agent', { key: keyFor('viewer') });

    expect(await screen.findByText(/LLM not configured/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Diagnose' }).disabled).toBe(true);
  });
});
