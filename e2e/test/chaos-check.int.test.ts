import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { createPool, query, type Pool } from '@hookrelay/core';
import { checkDeliveries } from '../src/chaos';

/**
 * The chaos scripts' database check, on the test database. Each test writes its own tenant with rows
 * in exactly the shape a bug would leave behind, and expects the check to find them (and only them).
 */
describe('checkDeliveries', () => {
  let pool: Pool;

  beforeAll(() => {
    const url = process.env['DATABASE_URL'];
    if (!url) throw new Error('DATABASE_URL must be set for integration tests');
    pool = createPool(url, { applicationName: 'hookrelay-test', onError: () => {} });
  });

  afterAll(async () => {
    await pool.end();
  });

  type Attempt = [attemptNo: number, round: number, outcome: string];

  async function tenantWithEndpoint(): Promise<{ tenantId: string; endpointId: string }> {
    const [tenant] = await query<{ id: string }>(
      pool,
      `INSERT INTO tenants (name) VALUES ('chaos check') RETURNING id`,
    );
    const [endpoint] = await query<{ id: string }>(
      pool,
      `INSERT INTO endpoints (tenant_id, url) VALUES ($1, 'https://example.com/hook') RETURNING id`,
      [tenant?.id],
    );
    return { tenantId: tenant?.id ?? '', endpointId: endpoint?.id ?? '' };
  }

  /** One event with one delivery in `status`, its attempt rows, and attempt_count (default: rows). */
  async function delivery(
    t: { tenantId: string; endpointId: string },
    status: string,
    attempts: Attempt[],
    attemptCount = attempts.length,
  ): Promise<string> {
    const [event] = await query<{ id: string }>(
      pool,
      `INSERT INTO events (tenant_id, type, payload) VALUES ($1, 'order.created', '{}') RETURNING id`,
      [t.tenantId],
    );
    const round = Math.max(1, ...attempts.map(([, r]) => r));
    const [row] = await query<{ id: string }>(
      pool,
      `INSERT INTO deliveries (tenant_id, event_id, endpoint_id, status, attempt_count, round)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [t.tenantId, event?.id, t.endpointId, status, attemptCount, round],
    );
    for (const [attemptNo, attemptRound, outcome] of attempts) {
      await query(
        pool,
        `INSERT INTO delivery_attempts (delivery_id, tenant_id, attempt_no, round, outcome)
         VALUES ($1, $2, $3, $4, $5)`,
        [row?.id, t.tenantId, attemptNo, attemptRound, outcome],
      );
    }
    return row?.id ?? '';
  }

  it('retries, a crash closed as lease_expired and a dead delivery are all fine', async () => {
    const t = await tenantWithEndpoint();
    await delivery(t, 'delivered', [[1, 1, 'success']]);
    await delivery(t, 'delivered', [
      [1, 1, 'lease_expired'],
      [2, 1, 'http_error'],
      [3, 1, 'success'],
    ]);
    await delivery(t, 'dead', [
      [1, 1, 'timeout'],
      [2, 1, 'http_error'],
    ]);

    expect(await checkDeliveries(pool, t.tenantId)).toEqual({
      events: 3,
      deliveries: 3,
      byStatus: { delivered: 2, dead: 1 },
      attemptsByOutcome: { success: 2, lease_expired: 1, http_error: 2, timeout: 1 },
      unfinished: [],
      doubleSuccess: [],
      badNumbering: [],
      openAttempts: [],
    });
  });

  it('finds unfinished deliveries, double successes, numbering errors and open attempts', async () => {
    const t = await tenantWithEndpoint();
    const retrying = await delivery(t, 'retrying', [[1, 1, 'http_error']]);
    const pending = await delivery(t, 'pending', []);
    const twice = await delivery(t, 'delivered', [
      [1, 1, 'success'],
      [2, 1, 'success'],
    ]);
    const gap = await delivery(t, 'delivered', [
      [1, 1, 'http_error'],
      [3, 1, 'success'],
    ]);
    const uncounted = await delivery(t, 'delivered', [[1, 1, 'success']], 2);
    const open = await delivery(t, 'dead', [
      [1, 1, 'in_flight'],
      [2, 1, 'http_error'],
    ]);

    const report = await checkDeliveries(pool, t.tenantId);
    expect(report.unfinished.sort()).toEqual([retrying, pending].sort());
    expect(report.doubleSuccess).toEqual([twice]);
    expect(report.badNumbering.sort()).toEqual([gap, uncounted].sort());
    expect(report.openAttempts).toEqual([open]);
    expect(report.byStatus).toEqual({ retrying: 1, pending: 1, delivered: 3, dead: 1 });
  });

  it('a success in round 1 and another after a replay (round 2) is not a duplicate', async () => {
    const t = await tenantWithEndpoint();
    await delivery(t, 'delivered', [
      [1, 1, 'success'],
      [2, 2, 'success'],
    ]);
    expect((await checkDeliveries(pool, t.tenantId)).doubleSuccess).toEqual([]);
  });

  it("only looks at the given tenant's rows", async () => {
    const mine = await tenantWithEndpoint();
    const other = await tenantWithEndpoint();
    await delivery(mine, 'delivered', [[1, 1, 'success']]);
    await delivery(other, 'retrying', [[1, 1, 'http_error']]);

    const report = await checkDeliveries(pool, mine.tenantId);
    expect(report).toMatchObject({ events: 1, deliveries: 1, unfinished: [] });
  });
});
