import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { query, type Pool } from '@hookrelay/core';
import { claimDelivery } from '../src/lease';
import { attemptRows, createFixture, deliveryRow, integrationPool } from './fixtures';

/**
 * Tests for claimDelivery() (BUILD_SPEC 5.3) against real PostgreSQL.
 */
describe('claimDelivery()', () => {
  let pool: Pool;
  const LEASE = 60_000;

  beforeAll(() => {
    pool = integrationPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  const claim = (deliveryId: string, workerId = 'worker-a', leaseMs = LEASE) =>
    claimDelivery(pool, { deliveryId, workerId, leaseMs });

  it('claims a pending delivery and records attempt 1 as in_flight, atomically', async () => {
    const f = await createFixture(pool);
    const before = Date.now();

    const claimed = await claim(f.deliveryId);

    expect(claimed).toMatchObject({
      attemptNo: 1,
      round: 1,
      roundAttempts: 1,
      tenantId: f.tenantId,
    });
    expect(typeof claimed?.attemptId).toBe('string');

    const row = await deliveryRow(pool, f.deliveryId);
    expect(row).toMatchObject({
      status: 'in_flight',
      lease_owner: 'worker-a',
      attempt_count: 1,
      round_attempts: 1,
    });
    // The lease is about LEASE ms from now (database clock; allow some slack for clock skew).
    const leaseEnd = row.lease_expires_at?.getTime() ?? 0;
    expect(leaseEnd).toBeGreaterThan(before + LEASE - 5_000);
    expect(leaseEnd).toBeLessThan(Date.now() + LEASE + 5_000);
    expect(claimed?.leaseExpiresAt.getTime()).toBe(leaseEnd);

    const attempts = await attemptRows(pool, f.deliveryId);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      id: claimed?.attemptId,
      tenant_id: f.tenantId,
      attempt_no: 1,
      round: 1,
      outcome: 'in_flight',
      finished_at: null,
    });
  });

  it('double claim: while the lease is valid, a second worker gets nothing', async () => {
    const f = await createFixture(pool);
    expect(await claim(f.deliveryId, 'worker-a')).not.toBeNull();

    expect(await claim(f.deliveryId, 'worker-b')).toBeNull();
    expect(await claim(f.deliveryId, 'worker-a')).toBeNull(); // not even the owner re-claims

    expect((await deliveryRow(pool, f.deliveryId)).lease_owner).toBe('worker-a');
    expect(await attemptRows(pool, f.deliveryId)).toHaveLength(1);
  });

  it('expired lease: the delivery is claimable again (crashed worker) and gets a new attempt', async () => {
    const f = await createFixture(pool);
    await claim(f.deliveryId, 'worker-a');
    // Simulate time passing: worker-a "crashed" and its lease ran out.
    await query(
      pool,
      `UPDATE deliveries SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [f.deliveryId],
    );

    const second = await claim(f.deliveryId, 'worker-b');

    expect(second).toMatchObject({ attemptNo: 2, roundAttempts: 2 });
    expect(await deliveryRow(pool, f.deliveryId)).toMatchObject({
      status: 'in_flight',
      lease_owner: 'worker-b',
      attempt_count: 2,
    });
    // The crashed attempt stays visible and counts: it is closed as lease_expired.
    const attempts = await attemptRows(pool, f.deliveryId);
    expect(attempts.map((a) => [a.attempt_no, a.outcome, a.error_class])).toEqual([
      [1, 'lease_expired', 'lease_expired'],
      [2, 'in_flight', null],
    ]);
    expect(attempts[0]?.finished_at).toBeInstanceOf(Date);
  });

  it('uses the given lease length (a 2 s lease expires; a valid one does not)', async () => {
    const f = await createFixture(pool);
    await claim(f.deliveryId, 'worker-a', 2_000);
    expect(await claim(f.deliveryId, 'worker-b')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 2_300));
    expect(await claim(f.deliveryId, 'worker-b')).toMatchObject({ attemptNo: 2 });
  }, 15_000);

  it('a retrying delivery is claimable', async () => {
    const f = await createFixture(pool, { deliveryStatus: 'retrying' });
    expect(await claim(f.deliveryId)).toMatchObject({ attemptNo: 1 });
  });

  it('a deferred delivery (breaker open / rate limited) loses its defer_reason when claimed', async () => {
    const f = await createFixture(pool, { deliveryStatus: 'retrying' });
    await query(pool, "UPDATE deliveries SET defer_reason = 'rate_limited' WHERE id = $1", [
      f.deliveryId,
    ]);
    expect(await claim(f.deliveryId)).toMatchObject({ attemptNo: 1 });
    expect((await deliveryRow(pool, f.deliveryId)).defer_reason).toBeNull();
  });

  it.each([['delivered'], ['dead'], ['parked']] as const)(
    'a %s delivery is not claimable and gets no attempt row',
    async (status) => {
      const f = await createFixture(pool, { deliveryStatus: status });
      expect(await claim(f.deliveryId)).toBeNull();
      expect((await deliveryRow(pool, f.deliveryId)).status).toBe(status);
      expect(await attemptRows(pool, f.deliveryId)).toHaveLength(0);
    },
  );

  it('an unknown delivery id returns null', async () => {
    expect(await claim('00000000-0000-4000-8000-000000000000')).toBeNull();
  });

  it('parallel claims (Promise.all): exactly one worker wins', async () => {
    const f = await createFixture(pool);
    const workers = Array.from({ length: 10 }, (_, i) => `worker-${i}`);

    const results = await Promise.all(workers.map((w) => claim(f.deliveryId, w)));

    const winners = results.filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    const row = await deliveryRow(pool, f.deliveryId);
    expect(row.attempt_count).toBe(1);
    expect(workers).toContain(row.lease_owner);
    expect(await attemptRows(pool, f.deliveryId)).toHaveLength(1);
  });

  it('claim and attempt insert are one transaction: if the insert fails, the claim is rolled back', async () => {
    const f = await createFixture(pool);
    // Occupy attempt_no 1, so the claim's INSERT hits UNIQUE (delivery_id, attempt_no).
    await query(
      pool,
      `INSERT INTO delivery_attempts (delivery_id, tenant_id, attempt_no, round, outcome)
       VALUES ($1, $2, 1, 1, 'success')`,
      [f.deliveryId, f.tenantId],
    );

    await expect(claim(f.deliveryId)).rejects.toThrow();

    expect(await deliveryRow(pool, f.deliveryId)).toMatchObject({
      status: 'pending',
      attempt_count: 0,
      lease_owner: null,
    });
  });

  it('after a replay (round 2), attempt_no keeps counting and round_attempts restarts', async () => {
    const f = await createFixture(pool);
    await query(
      pool,
      `UPDATE deliveries SET round = 2, round_attempts = 0, attempt_count = 3 WHERE id = $1`,
      [f.deliveryId],
    );

    expect(await claim(f.deliveryId)).toMatchObject({ attemptNo: 4, round: 2, roundAttempts: 1 });
    expect((await attemptRows(pool, f.deliveryId))[0]).toMatchObject({ attempt_no: 4, round: 2 });
  });
});
