import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { query } from '@hookrelay/core';
import { waitFor } from '../src/processes';
import {
  attemptsOf,
  configureHook,
  createEndpoint,
  createTenant,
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
 * End to end, at-least-once under a crash (BUILD_SPEC 10.1 scenario 4): a worker is killed with
 * SIGKILL while the receiver is still processing its request.
 *   - nothing was recorded and the Kafka offset was not committed;
 *   - the lease expires: the next worker's reconciler closes attempt 1 as lease_expired and schedules
 *     a retry (or the worker re-reads the uncommitted message and re-claims the expired lease);
 *   - the delivery is sent again, and the receiver sees the SAME webhook-id twice and dedupes it.
 */
describe('e2e: worker killed mid-delivery', () => {
  let stack: Stack;
  const WORKER_ENV = { LEASE_MS: '4000', RETRY_BASE_MS: '1000', RECONCILER_INTERVAL_MS: '1000' };

  beforeAll(async () => {
    stack = await startStack('crash');
  }, 180_000);

  afterAll(async () => {
    await stopStack(stack);
  });

  it('lease expiry makes the delivery claimable again; the receiver dedupes by webhook-id', async () => {
    const tenant = await createTenant(stack, 'crash');
    const endpoint = await createEndpoint(stack, tenant, 'crash');
    // The receiver takes 2 s to process each request: long enough to kill the worker in between.
    await configureHook(stack, 'crash', {
      secret: endpoint.signing_secret,
      mode: { type: 'latency', ms: 2_000 },
    });

    const workerA = await startWorker(stack, 'e2e-worker-a', WORKER_ENV);
    // Messages left on deliveries.v1 by other runs (chaos scripts, aborted runs) are skipped first.
    await waitForGroupReady(stack, 1, 240_000);
    const eventId = await sendEvent(stack, tenant, 'order.created', { order_id: 'ord_crash' });

    // Worker A has sent the request; the receiver is still busy with it. Crash A now.
    await waitFor(
      'the receiver to get attempt 1',
      async () => (await receivedRequests(stack, 'crash')).length === 1,
      {
        timeoutMs: 60_000,
        context: stack.logs,
      },
    );
    await workerA.kill();

    const [stuck] = await query<{ id: string; status: string; lease_owner: string | null }>(
      stack.db,
      `SELECT id, status, lease_owner FROM deliveries WHERE event_id = $1`,
      [eventId],
    );
    expect(stuck).toMatchObject({ status: 'in_flight', lease_owner: 'e2e-worker-a' });
    const deliveryId = stuck?.id ?? '';
    expect(await attemptsOf(stack, deliveryId)).toEqual([
      { attempt_no: 1, outcome: 'in_flight', status_code: null },
    ]);

    // Wait for the lease to run out (database clock), then start another worker in the same group.
    await waitFor('the lease to expire', async () => {
      const [row] = await query<{ expired: boolean }>(
        stack.db,
        `SELECT lease_expires_at < now() AS expired FROM deliveries WHERE id = $1`,
        [deliveryId],
      );
      return row?.expired;
    });
    await configureHook(stack, 'crash', { mode: { type: 'ok' } });
    await startWorker(stack, 'e2e-worker-b', WORKER_ENV);

    // B joins after the group notices A is gone (session timeout) and re-reads the uncommitted message.
    const delivery = await waitForDelivery(stack, tenant, eventId, 'delivered', 90_000);
    expect(delivery.attempt_count).toBe(2);
    // The crashed attempt is visible and counted, closed as lease_expired.
    expect(await attemptsOf(stack, deliveryId)).toEqual([
      { attempt_no: 1, outcome: 'lease_expired', status_code: null },
      { attempt_no: 2, outcome: 'success', status_code: 200 },
    ]);

    const requests = await receivedRequests(stack, 'crash');
    expect(requests).toHaveLength(2);
    expect(requests.map((r) => r.webhook_id)).toEqual([`msg_${eventId}`, `msg_${eventId}`]);
    expect(requests[0]).toMatchObject({ attempt: '1', verification: 'ok', sender_gone: true });
    expect(requests[1]).toMatchObject({
      attempt: '2',
      verification: 'ok',
      seen_before: true,
      deduplicated: true,
      response_status: 200,
    });
  }, 420_000);
});
