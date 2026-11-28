import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { delivery, DELIVERY_ID, keyFor, me, mockApi, renderApp } from './helpers';

const detail = (overrides = {}) => ({ ...delivery(overrides), attempts: [] });

describe('role-aware rendering (convenience only: the API enforces every rule)', () => {
  it('a viewer sees a dead delivery but no Replay button, and no selection on the dead-letter list', async () => {
    mockApi({
      'GET /v1/me': { body: me('viewer') },
      [`GET /v1/deliveries/${DELIVERY_ID}`]: { body: detail() },
      'GET /v1/deliveries': { body: { data: [delivery()], next_cursor: null } },
      'GET /v1/endpoints': { body: { data: [], next_cursor: null } },
    });
    const { router } = renderApp(`/deliveries/${DELIVERY_ID}`, { key: keyFor('viewer') });

    expect(await screen.findByText('dead')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Replay' })).toBeNull();

    await router.navigate('/dead-letters');
    expect(await screen.findByRole('heading', { name: 'Dead letters' })).toBeTruthy();
    await screen.findByRole('link', { name: DELIVERY_ID.slice(0, 8) });
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Replay selected/ })).toBeNull();
  });

  it('an operator replays a dead delivery: confirm first, then POST /v1/deliveries/:id/replay', async () => {
    const { calls } = mockApi({
      'GET /v1/me': { body: me('operator') },
      [`GET /v1/deliveries/${DELIVERY_ID}`]: { body: detail() },
      [`POST /v1/deliveries/${DELIVERY_ID}/replay`]: {
        body: delivery({ status: 'pending', round: 2, round_attempts: 0 }),
      },
    });
    renderApp(`/deliveries/${DELIVERY_ID}`, { key: keyFor('operator') });
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Replay' }));
    const dialog = screen.getByRole('dialog', { name: 'Replay this dead delivery?' });
    expect(calls.some((c) => c.method === 'POST')).toBe(false); // nothing happens before confirming
    await user.click(within(dialog).getByRole('button', { name: 'Replay' }));

    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1));
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url).toBe(`/v1/deliveries/${DELIVERY_ID}/replay`);
    expect(post?.headers['authorization']).toBe(`Bearer ${keyFor('operator')}`);
    expect(await screen.findByText(/new round started/)).toBeTruthy();
  });

  it('a retrying delivery says why it waits: breaker open, without a failed attempt', async () => {
    mockApi({
      'GET /v1/me': { body: me('viewer') },
      [`GET /v1/deliveries/${DELIVERY_ID}`]: {
        body: detail({
          status: 'retrying',
          defer_reason: 'breaker_open',
          next_attempt_at: new Date(Date.now() + 30_000).toISOString(),
          dead_at: null,
        }),
      },
    });
    renderApp(`/deliveries/${DELIVERY_ID}`, { key: keyFor('viewer') });

    expect(await screen.findByText('Why delayed? Breaker open')).toBeTruthy();
    expect(screen.getByText(/circuit breaker is open, so no request was sent/)).toBeTruthy();
  });
});
