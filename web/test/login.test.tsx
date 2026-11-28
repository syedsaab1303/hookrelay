import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { apiError, keyFor, me, mockApi, renderApp, stats } from './helpers';

describe('login', () => {
  it('checks the pasted key with GET /v1/me, keeps it for this tab and shows tenant and role', async () => {
    const { calls } = mockApi({
      'GET /v1/me': { body: me('viewer') },
      'GET /v1/stats': { body: stats() },
    });
    renderApp('/login');
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('API key'), keyFor('viewer'));
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeTruthy();
    expect(screen.getByText('Acme Payments')).toBeTruthy();
    expect(screen.getAllByText('viewer').length).toBeGreaterThan(0);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${keyFor('viewer')}` },
    });
    expect(sessionStorage.getItem('hookrelay.apiKey')).toBe(keyFor('viewer'));
    // Viewers do not see the admin-only Settings screen in the navigation.
    expect(screen.queryByRole('link', { name: 'Settings' })).toBeNull();
  });

  it('refuses an ingest key (it cannot read anything) and keeps nothing', async () => {
    mockApi({ 'GET /v1/me': { body: me('ingest') } });
    renderApp('/login');
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('API key'), keyFor('ingest'));
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect((await screen.findByRole('alert')).textContent).toMatch(/cannot use the dashboard/);
    expect(sessionStorage.getItem('hookrelay.apiKey')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Sign in to HookRelay' })).toBeTruthy();
  });

  it('a protected page without a session goes to login; a 401 later signs the user out', async () => {
    mockApi({
      'GET /v1/me': { body: me('admin') },
      // The key gets revoked while the dashboard is open.
      'GET /v1/stats': {
        status: 401,
        body: apiError('unauthorized', 'Missing or invalid API key'),
      },
    });
    renderApp('/', { key: keyFor('admin') });

    expect(await screen.findByText(/no longer valid/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Sign in to HookRelay' })).toBeTruthy();
    expect(sessionStorage.getItem('hookrelay.apiKey')).toBeNull();
  });
});
