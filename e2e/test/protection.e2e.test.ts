import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { breakerKey, query } from '@hookrelay/core';
import { waitFor } from '../src/processes';
import {
  apiRaw,
  attemptsOf,
  configureHook,
  createEndpoint,
  createTenant,
  insertEndpointUnchecked,
  receivedRequests,
  sendEvent,
  startStack,
  startWorker,
  waitForGroupReady,
  stopStack,
  waitForDelivery,
  type Stack,
} from '../src/stack';

/**
 * M4 end to end (BUILD_SPEC 10.1 scenarios 6, 7 and 8) with TWO worker processes in one group.
 */
const WORKER_ENV = {
  RETRY_BASE_MS: '500',
  RETRY_CAP_MS: '5000',
  RETRY_MAX_ATTEMPTS: '20',
  SCHEDULER_POLL_MS: '100',
  BREAKER_FAILURE_THRESHOLD: '5',
  BREAKER_COOLDOWN_MS: '4000',
  BREAKER_MAX_COOLDOWN_MS: '8000',
  LEASE_MS: '10000',
};

describe('e2e: rate limit, circuit breaker, SSRF', () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack('protection');
    await Promise.all([
      startWorker(stack, 'e2e-protect-1', WORKER_ENV),
      startWorker(stack, 'e2e-protect-2', WORKER_ENV),
    ]);
    // Messages left on deliveries.v1 by other runs (chaos scripts, aborted runs) are skipped first.
    await waitForGroupReady(stack, 2, 240_000);
  }, 420_000);

  afterAll(async () => {
    await stopStack(stack);
  });

  /** Event ids -> wait until every delivery of the tenant is delivered. */
  async function waitAllDelivered(tenantId: string, expected: number, timeoutMs: number) {
    await waitFor(
      `${expected} deliveries delivered`,
      async () => {
        const [row] = await query<{ n: number }>(
          stack.db,
          `SELECT count(*)::int AS n FROM deliveries WHERE tenant_id = $1 AND status = 'delivered'`,
          [tenantId],
        );
        return (row?.n ?? 0) >= expected;
      },
      { timeoutMs, intervalMs: 500, context: stack.logs },
    );
  }

  it('scenario 6: a burst of 100 events with limit 10/s (burst 5) -> all delivered, rate stays within the limit', async () => {
    const tenant = await createTenant(stack, 'burst');
    const endpoint = await createEndpoint(stack, tenant, 'burst', {
      rate_limit_per_sec: 10,
      rate_limit_burst: 5,
    });
    await configureHook(stack, 'burst', { secret: endpoint.signing_secret });

    for (let batch = 0; batch < 10; batch += 1) {
      await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          sendEvent(stack, tenant, 'order.created', { n: batch * 10 + i }),
        ),
      );
    }
    await waitAllDelivered(tenant.id, 100, 120_000);

    const at = (await receivedRequests(stack, 'burst'))
      .map((r) => Date.parse(r.received_at))
      .sort((a, b) => a - b);
    expect(at).toHaveLength(100);
    // The bucket hands out at most burst + rate x T tokens in any T seconds. Check that where the
    // limiter acts: the moment each attempt was claimed (Postgres clock, right after the token).
    const claimed = (
      await query<{ t: number }>(
        stack.db,
        `SELECT (extract(epoch FROM started_at) * 1000)::float8 AS t
           FROM delivery_attempts WHERE tenant_id = $1 ORDER BY 1`,
        [tenant.id],
      )
    ).map((r) => r.t);
    const busiest = (times: number[], ms: number) =>
      Math.max(...times.map((start) => times.filter((t) => t >= start && t < start + ms).length));
    expect(claimed).toHaveLength(100);
    expect(busiest(claimed, 1_000)).toBeLessThanOrEqual(5 + 10 + 1); // +1: millisecond rounding
    expect(busiest(claimed, 2_000)).toBeLessThanOrEqual(5 + 20 + 1);
    // At the receiver, arrivals jitter a little (signing, network), so we check the average rate.
    const spanSeconds = ((at.at(-1) ?? 0) - (at[0] ?? 0)) / 1000;
    expect((at.length - 5) / spanSeconds).toBeLessThanOrEqual(10 * 1.1);
    // 100 requests at 10/s after a burst of 5 cannot take less than ~9.5 s.
    expect(spanSeconds).toBeGreaterThanOrEqual(8.5);

    // Waiting for a token is a deferral, not an attempt: every delivery took exactly one attempt.
    const [attempts] = await query<{ max: number }>(
      stack.db,
      `SELECT max(attempt_count)::int AS max FROM deliveries WHERE tenant_id = $1`,
      [tenant.id],
    );
    expect(attempts?.max).toBe(1);
  }, 180_000);

  it('scenario 7: the breaker opens while the receiver is down (hits stop), then recovers via one probe', async () => {
    const tenant = await createTenant(stack, 'breaker');
    const endpoint = await createEndpoint(stack, tenant, 'cb');
    await configureHook(stack, 'cb', {
      secret: endpoint.signing_secret,
      mode: { type: 'fail_500' },
    });

    for (let i = 0; i < 8; i += 1) await sendEvent(stack, tenant, 'order.created', { n: i });

    await waitFor(
      'the breaker to open',
      async () => (await stack.redis.hget(breakerKey(endpoint.id), 'state')) === 'open',
      {
        timeoutMs: 60_000,
        context: stack.logs,
      },
    );
    await new Promise((r) => setTimeout(r, 300)); // let an attempt already on the wire land
    const hitsAtOpen = (await receivedRequests(stack, 'cb')).length;
    expect(hitsAtOpen).toBeGreaterThanOrEqual(5);

    // While open (cooldown 4 s), nobody calls the dead receiver.
    await new Promise((r) => setTimeout(r, 2_500));
    expect((await receivedRequests(stack, 'cb')).length).toBe(hitsAtOpen);

    const health = await apiRaw(stack, tenant, 'GET', `/v1/endpoints/${endpoint.id}/health`);
    expect(health.json).toMatchObject({ breaker: { state: 'open' } });

    // The receiver comes back: after the cooldown ONE probe goes through, succeeds, and closes it.
    await configureHook(stack, 'cb', { mode: { type: 'ok' } });
    await waitAllDelivered(tenant.id, 8, 60_000);
    expect(await stack.redis.exists(breakerKey(endpoint.id))).toBe(0); // closed and forgotten

    const requests = await receivedRequests(stack, 'cb');
    const firstOk = requests.findIndex((r) => r.response_status === 200);
    expect(firstOk).toBe(hitsAtOpen); // the very next request after the outage was the probe
    // The probe was alone: the second request after the outage came after the probe's answer.
    const probeAt = Date.parse(requests[firstOk]?.received_at ?? '');
    expect(requests.slice(firstOk + 1).every((r) => Date.parse(r.received_at) >= probeAt)).toBe(
      true,
    );
  }, 120_000);

  describe('scenario 8: SSRF', () => {
    it.each([
      ['https://169.254.169.254/latest/meta-data/', 'link-local'],
      ['https://10.0.0.5/internal', 'private'],
      ['https://[::1]/', 'loopback'],
      ['https://localhost/hook', 'resolves to'],
    ])('registration of %s is refused (400)', async (url, reason) => {
      const tenant = await createTenant(stack, `ssrf-${Math.random()}`);
      const res = await apiRaw(stack, tenant, 'POST', '/v1/endpoints', { url });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.json)).toContain(reason);
    });

    it('a stored endpoint pointing at the metadata IP is blocked at delivery time: ssrf_blocked, no request', async () => {
      const tenant = await createTenant(stack, 'ssrf-stored');
      await insertEndpointUnchecked(stack, tenant, 'https://169.254.169.254/latest/meta-data/');

      const eventId = await sendEvent(stack, tenant, 'order.created', { n: 1 });
      const delivery = await waitForDelivery(stack, tenant, eventId, 'retrying', 60_000);
      const [first] = await attemptsOf(stack, delivery.id);
      expect(first).toMatchObject({ attempt_no: 1, outcome: 'ssrf_blocked', status_code: null });
    }, 90_000);

    it('a redirect to an internal address is not followed (302 = failed attempt)', async () => {
      const tenant = await createTenant(stack, 'ssrf-redirect');
      const endpoint = await createEndpoint(stack, tenant, 'redir');
      await configureHook(stack, 'redir', {
        secret: endpoint.signing_secret,
        mode: { type: 'redirect_302', to: 'http://169.254.169.254/latest/meta-data/' },
      });

      const eventId = await sendEvent(stack, tenant, 'order.created', { n: 1 });
      const delivery = await waitForDelivery(stack, tenant, eventId, 'retrying', 60_000);
      expect(delivery.last_status_code).toBe(302);
      expect((await attemptsOf(stack, delivery.id))[0]).toMatchObject({
        outcome: 'http_error',
        status_code: 302,
      });
    }, 90_000);
  });
});
