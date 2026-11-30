import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { generateSigningSecret } from '@hookrelay/core';
import {
  attemptsOf,
  configureHook,
  createEndpoint,
  createTenant,
  publishPointer,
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
 * End to end (BUILD_SPEC 10.1 scenarios 1 and 5): POST /v1/events on the real API -> outbox -> Kafka
 * -> real worker process -> signed POST -> real mock receiver, which verifies the signature.
 */
describe('e2e: event to verified webhook', () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack('delivery');
    // Retries far in the future: these tests look at first attempts only (retries: retries.e2e.test.ts).
    await startWorker(stack, 'e2e-worker-1', { RETRY_BASE_MS: '600000' });
    // Messages left on deliveries.v1 by other runs (chaos scripts, aborted runs) are skipped first.
    await waitForGroupReady(stack, 1, 240_000);
  }, 420_000);

  afterAll(async () => {
    await stopStack(stack);
  });

  it('happy path: delivered once, signature verified by the receiver', async () => {
    const tenant = await createTenant(stack, 'happy');
    const endpoint = await createEndpoint(stack, tenant, 'happy');
    // Like a customer pasting the signing secret into their server's config.
    await configureHook(stack, 'happy', { secret: endpoint.signing_secret, mode: { type: 'ok' } });

    const eventId = await sendEvent(stack, tenant, 'order.created', {
      order_id: 'ord_1',
      amount: 49900,
    });
    const delivery = await waitForDelivery(stack, tenant, eventId, 'delivered');

    expect(delivery).toMatchObject({ attempt_count: 1, last_status_code: 200 });
    expect(await receivedRequests(stack, 'happy')).toEqual([
      expect.objectContaining({
        webhook_id: `msg_${eventId}`,
        attempt: '1',
        delivery_id: delivery.id,
        event_type: 'order.created',
        verification: 'ok',
        deduplicated: false,
        response_status: 200,
      }),
    ]);
    expect(await attemptsOf(stack, delivery.id)).toEqual([
      { attempt_no: 1, outcome: 'success', status_code: 200 },
    ]);
  }, 90_000);

  it('a receiver holding a different secret rejects the signature: failed attempt, not delivered', async () => {
    const tenant = await createTenant(stack, 'wrong-secret');
    await createEndpoint(stack, tenant, 'wrong');
    await configureHook(stack, 'wrong', { secret: generateSigningSecret() });

    const eventId = await sendEvent(stack, tenant, 'order.created', { order_id: 'ord_2' });
    const delivery = await waitForDelivery(stack, tenant, eventId, 'retrying');

    expect(delivery).toMatchObject({ attempt_count: 1, last_status_code: 400 });
    expect(await receivedRequests(stack, 'wrong')).toEqual([
      expect.objectContaining({ verification: 'invalid_signature', response_status: 400 }),
    ]);
    expect(await attemptsOf(stack, delivery.id)).toEqual([
      { attempt_no: 1, outcome: 'http_error', status_code: 400 },
    ]);
  }, 90_000);

  it('a duplicate Kafka message creates no second attempt and no second request', async () => {
    const tenant = await createTenant(stack, 'duplicate');
    const endpoint = await createEndpoint(stack, tenant, 'dup');
    await configureHook(stack, 'dup', { secret: endpoint.signing_secret });

    const first = await sendEvent(stack, tenant, 'order.created', { n: 1 });
    const delivery = await waitForDelivery(stack, tenant, first, 'delivered');

    // The same pointer again, as a relay crash between publish and mark would produce (M1.4).
    await publishPointer(stack, {
      delivery_id: delivery.id,
      tenant_id: tenant.id,
      endpoint_id: endpoint.id,
      round: 1,
      reason: 'initial',
    });
    // Same key (endpoint id) = same partition, so the next event is handled after the duplicate:
    // once it is delivered, we know the worker has already seen (and skipped) the duplicate.
    const second = await sendEvent(stack, tenant, 'order.created', { n: 2 });
    await waitForDelivery(stack, tenant, second, 'delivered');

    expect(await attemptsOf(stack, delivery.id)).toHaveLength(1);
    const forFirst = (await receivedRequests(stack, 'dup')).filter(
      (r) => r.webhook_id === `msg_${first}`,
    );
    expect(forFirst).toHaveLength(1);
  }, 90_000);
});
