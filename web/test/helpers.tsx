import { QueryClient } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { createMemoryRouter } from 'react-router';
import { vi } from 'vitest';
import { setApiKey } from '../src/api/client';
import type { Delivery, MeResponse, Role, Stats } from '../src/api/types';
import { App } from '../src/App';
import { routes } from '../src/routes';

/** One recorded request to the fake API. */
export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };
type Handler = Reply | ((call: Call) => Reply);

/**
 * Replaces `fetch` with a fake API: `'GET /v1/me': { body: ... }`. The key is method + path (query
 * strings ignored). Unknown routes answer 404 in the API's error shape. Every call is recorded.
 */
export function mockApi(handlers: Record<string, Handler>): { calls: Call[] } {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init.method ?? 'GET';
      const call: Call = {
        method,
        url,
        headers: (init.headers ?? {}) as Record<string, string>,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      const handler = handlers[`${method} ${url.split('?')[0]}`];
      const reply: Reply = !handler
        ? { status: 404, body: apiError('not_found', `no mock for ${method} ${url}`) }
        : typeof handler === 'function'
          ? handler(call)
          : handler;
      const status = reply.status ?? 200;
      return new Response(
        status === 204 || reply.body === undefined ? null : JSON.stringify(reply.body),
        {
          status,
          headers: { 'content-type': 'application/json', ...reply.headers },
        },
      );
    }),
  );
  return { calls };
}

export const apiError = (code: string, message: string, requestId = 'req-test-1') => ({
  error: { code, message, request_id: requestId },
});

/** Renders the whole app at `path`, optionally already signed in with `key`. */
export function renderApp(path: string, { key }: { key?: string } = {}) {
  setApiKey(key ?? null);
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<App router={router} queryClient={queryClient} />);
  return { router };
}

const CAPABILITIES: Record<Role, MeResponse['capabilities']> = {
  admin: [
    'events:send',
    'data:read',
    'endpoints:manage',
    'deliveries:replay',
    'secrets:rotate',
    'admin:manage',
    'agent:run',
    'agent:approve',
  ],
  operator: [
    'events:send',
    'data:read',
    'endpoints:manage',
    'deliveries:replay',
    'agent:run',
    'agent:approve',
  ],
  viewer: ['data:read', 'agent:run'],
  ingest: ['events:send'],
};

export const keyFor = (role: Role) => `hr_live_${role}_key_for_tests`;

export function me(role: Role): MeResponse {
  return {
    tenant: { id: '11111111-1111-4111-8111-111111111111', name: 'Acme Payments' },
    role,
    key: {
      id: '22222222-2222-4222-8222-222222222222',
      name: `${role} key`,
      prefix: 'hr_live_ab12cd34',
    },
    capabilities: CAPABILITIES[role],
  };
}

export const DELIVERY_ID = '33333333-3333-4333-8333-333333333333';
const EVENT_ID = '44444444-4444-4444-8444-444444444444';
const ENDPOINT_ID = '55555555-5555-4555-8555-555555555555';

export function delivery(overrides: Partial<Delivery> = {}): Delivery {
  const created = new Date(Date.now() - 120_000).toISOString();
  return {
    id: DELIVERY_ID,
    event_id: EVENT_ID,
    endpoint_id: ENDPOINT_ID,
    status: 'dead',
    attempt_count: 6,
    round: 1,
    round_attempts: 6,
    next_attempt_at: null,
    defer_reason: null,
    last_status_code: 500,
    last_error: 'http_500',
    delivered_at: null,
    dead_at: created,
    created_at: created,
    updated_at: created,
    ...overrides,
  };
}

export function stats(): Stats {
  const now = Date.now() - (Date.now() % 60_000);
  return {
    events_24h: 12,
    deliveries: { pending: 0, in_flight: 0, retrying: 1, delivered: 10, dead: 1, parked: 0 },
    attempts_24h: { finished: 20, succeeded: 15, failed: 5, success_rate: 0.75 },
    latency_ms_24h: { p50: 42, p95: 180, p99: 320 },
    breakers: { closed: 1, open: 1, half_open: 0, unknown: 0 },
    per_minute: Array.from({ length: 60 }, (_, i) => ({
      minute: new Date(now - (59 - i) * 60_000).toISOString(),
      succeeded: i % 7 === 0 ? 3 : 0,
      failed: i % 11 === 0 ? 1 : 0,
    })),
    latest_failures: [],
  };
}
