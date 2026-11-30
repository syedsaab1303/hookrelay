import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  createKafka,
  createLogger,
  exponentialMs,
  query,
  RETRY_SCHEDULE_KEY,
  TOPICS,
} from '@hookrelay/core';
import { waitFor } from '../src/processes';
import {
  apiRaw,
  configureHook,
  createEndpoint,
  createTenant,
  deliveryDetail,
  flushRedis,
  receivedRequests,
  replayDelivery,
  sendEvent,
  startStack,
  startWorker,
  waitForGroupReady,
  stopStack,
  waitForDelivery,
  type Stack,
} from '../src/stack';

/**
 * M3 end to end (BUILD_SPEC 10.1 scenarios 2 and 3, plus "flushing Redis loses nothing"):
 * real api, worker and receiver processes. Short timings so the suite runs in about a minute.
 */
const POLICY = { baseMs: 1_000, capMs: 20_000, maxAttempts: 4 };
const WORKER_ENV = {
  RETRY_BASE_MS: String(POLICY.baseMs),
  RETRY_CAP_MS: String(POLICY.capMs),
  RETRY_MAX_ATTEMPTS: String(POLICY.maxAttempts),
  SCHEDULER_POLL_MS: '100',
  RECONCILER_INTERVAL_MS: '1000',
  RECONCILE_RETRY_GRACE_MS: '2000',
  RECONCILE_PENDING_GRACE_MS: '60000',
};
/** Scheduler poll + outbox poll + Kafka round trip: how late a retry may arrive after it is due. */
const PIPELINE_SLACK_MS = 2_000;

describe('e2e: retries, dead letters, replay, self-healing', () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack('retries');
    await startWorker(stack, 'e2e-retry-worker', WORKER_ENV);
    // Messages left on deliveries.v1 by other runs (chaos scripts, aborted runs) are skipped first.
    await waitForGroupReady(stack, 1, 240_000);
  }, 420_000);

  afterAll(async () => {
    await stopStack(stack);
  });

  it('scenario 2: fails 3 times, then succeeds -> delivered with 4 attempts on the backoff schedule', async () => {
    const tenant = await createTenant(stack, 'flaky');
    const endpoint = await createEndpoint(stack, tenant, 'flaky');
    await configureHook(stack, 'flaky', {
      secret: endpoint.signing_secret,
      mode: { type: 'fail_first_n', n: 3 },
    });

    const eventId = await sendEvent(stack, tenant, 'order.created', { n: 1 });
    const delivery = await waitForDelivery(stack, tenant, eventId, 'delivered', 60_000);
    expect(delivery.attempt_count).toBe(4);

    const requests = await receivedRequests(stack, 'flaky');
    expect(requests.map((r) => [r.attempt, r.response_status, r.webhook_id])).toEqual([
      ['1', 500, `msg_${eventId}`],
      ['2', 500, `msg_${eventId}`],
      ['3', 500, `msg_${eventId}`],
      ['4', 200, `msg_${eventId}`],
    ]);
    // Gaps follow equal jitter: retry n waits between exp/2 and exp (+ pipeline latency).
    const at = requests.map((r) => Date.parse(r.received_at));
    for (let n = 1; n <= 3; n += 1) {
      const gap = (at[n] ?? 0) - (at[n - 1] ?? 0);
      const exp = exponentialMs(n, POLICY);
      expect(gap).toBeGreaterThanOrEqual(exp / 2 - 50);
      expect(gap).toBeLessThanOrEqual(exp + PIPELINE_SLACK_MS);
    }
  }, 90_000);

  it('scenario 3: down past max attempts -> dead (DLQ topic) -> replay -> delivered in round 2', async () => {
    const tenant = await createTenant(stack, 'down');
    const endpoint = await createEndpoint(stack, tenant, 'down');
    await configureHook(stack, 'down', {
      secret: endpoint.signing_secret,
      mode: { type: 'fail_500' },
    });

    const eventId = await sendEvent(stack, tenant, 'order.created', { n: 2 });
    const dead = await waitForDelivery(stack, tenant, eventId, 'dead', 60_000);
    expect(dead.attempt_count).toBe(POLICY.maxAttempts);

    // It is in the dead-letter list...
    const list = await apiRaw(
      stack,
      tenant,
      'GET',
      `/v1/deliveries?status=dead&endpoint_id=${endpoint.id}`,
    );
    expect((list.json as { data: { id: string }[] }).data.map((d) => d.id)).toEqual([dead.id]);
    // ...and on the deliveries.dlq.v1 topic (published by the outbox relay).
    expect(await readDlq(stack, dead.id)).toMatchObject({
      delivery_id: dead.id,
      attempt_count: 4,
      last_status_code: 500,
    });

    // The receiver recovers; an operator replays.
    await configureHook(stack, 'down', { mode: { type: 'ok' } });
    expect(await replayDelivery(stack, tenant, dead.id)).toMatchObject({
      status: 'pending',
      round: 2,
    });
    await waitForDelivery(stack, tenant, eventId, 'delivered', 60_000);

    const detail = await deliveryDetail(stack, tenant, dead.id);
    expect(detail).toMatchObject({ status: 'delivered', round: 2, attempt_count: 5 });
    expect(detail.attempts.map((a) => [a.round, a.outcome])).toEqual([
      [1, 'http_error'],
      [1, 'http_error'],
      [1, 'http_error'],
      [1, 'http_error'],
      [2, 'success'],
    ]);
    // Same webhook-id in every round: the receiver can dedupe a replay too.
    const ids = new Set((await receivedRequests(stack, 'down')).map((r) => r.webhook_id));
    expect([...ids]).toEqual([`msg_${eventId}`]);
  }, 120_000);

  it('Redis flushed while a retry is scheduled: the reconciler rebuilds it from Postgres, nothing is lost', async () => {
    const tenant = await createTenant(stack, 'flush');
    const endpoint = await createEndpoint(stack, tenant, 'flush');
    // A 429 with Retry-After: 5 keeps the retry in the Redis schedule for ~5 s: time to flush it.
    await configureHook(stack, 'flush', {
      secret: endpoint.signing_secret,
      mode: { type: 'rate_limit_429', retry_after: 5 },
    });

    const eventId = await sendEvent(stack, tenant, 'order.created', { n: 3 });
    const retrying = await waitForDelivery(stack, tenant, eventId, 'retrying', 60_000);
    await waitFor(
      'the retry to be in the Redis schedule',
      async () => (await stack.redis.zscore(RETRY_SCHEDULE_KEY, retrying.id)) !== null,
    );

    expect(await flushRedis(stack)).toBeGreaterThan(0);
    expect(await stack.redis.zscore(RETRY_SCHEDULE_KEY, retrying.id)).toBeNull();
    await configureHook(stack, 'flush', { mode: { type: 'ok' } });

    const delivered = await waitForDelivery(stack, tenant, eventId, 'delivered', 60_000);
    expect(delivered.attempt_count).toBe(2);
    const reasons = await query<{ reason: string }>(
      stack.db,
      `SELECT payload->>'reason' AS reason FROM outbox WHERE topic = $1 AND payload->>'delivery_id' = $2 ORDER BY id`,
      [TOPICS.deliveries, retrying.id],
    );
    // initial, then the reconciler's re-enqueue; never "retry" (the scheduler never saw it again:
    // Redis was empty). On a busy machine the worker may need longer than the 2 s grace to claim
    // it, so the reconciler can re-enqueue it twice; that duplicate is harmless by design
    // (attempt_count above is still 2: the lease and status checks stop a second attempt).
    const [first, ...rest] = reasons.map((r) => r.reason);
    expect(first).toBe('initial');
    expect(rest.length).toBeGreaterThanOrEqual(1);
    expect(rest.every((reason) => reason === 'reconcile')).toBe(true);
  }, 90_000);
});

/** Reads deliveries.dlq.v1 from the beginning until the record for `deliveryId` shows up. */
async function readDlq(stack: Stack, deliveryId: string): Promise<Record<string, unknown>> {
  const kafka = createKafka({
    brokers: stack.appEnv['KAFKA_BROKERS']?.split(',') ?? [],
    clientId: 'hookrelay-e2e-dlq',
    logger: createLogger({ service: 'e2e', level: 'silent' }),
  });
  const consumer = kafka.consumer({
    kafkaJS: { groupId: `e2e-dlq-${randomUUID()}`, fromBeginning: true, autoCommit: false },
  });
  let found: Record<string, unknown> | undefined;
  await consumer.connect();
  try {
    await consumer.subscribe({ topics: [TOPICS.deliveriesDlq] });
    await consumer.run({
      eachMessage: async ({ message }) => {
        try {
          const value = JSON.parse(message.value?.toString('utf8') ?? '') as Record<
            string,
            unknown
          >;
          if (value['delivery_id'] === deliveryId) found = value;
        } catch {
          // not ours / not JSON
        }
      },
    });
    return await waitFor('the DLQ record', async () => found, {
      timeoutMs: 30_000,
      context: stack.logs,
    });
  } finally {
    await consumer.disconnect();
  }
}
