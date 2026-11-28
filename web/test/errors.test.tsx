import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { apiError, delivery, keyFor, me, mockApi, renderApp } from './helpers';

describe('error states', () => {
  it('a failing list shows the API message and request id, and "Try again" recovers', async () => {
    let fail = true;
    mockApi({
      'GET /v1/me': { body: me('operator') },
      'GET /v1/endpoints': { body: { data: [], next_cursor: null } },
      'GET /v1/deliveries': () =>
        fail
          ? {
              status: 500,
              body: apiError('internal_error', 'Internal server error', 'req-abc-123'),
            }
          : { body: { data: [delivery({ status: 'delivered' })], next_cursor: null } },
    });
    renderApp('/deliveries', { key: keyFor('operator') });
    const user = userEvent.setup();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Internal server error');
    expect(alert.textContent).toContain('req-abc-123');

    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(within(await screen.findByRole('table')).getByText('delivered')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
