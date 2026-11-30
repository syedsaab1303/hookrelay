import { query, withTransaction, type Pool } from '@hookrelay/core';

/**
 * Lease claim (BUILD_SPEC 5.3). Tests: apps/worker/test/lease.int.test.ts (real PostgreSQL).
 *
 * Why a lease: a delivery can reach workers more than once (duplicate Kafka messages, the reconciler,
 * a crashed worker's partition moving to another one). The claim is what makes sure only ONE worker
 * sends a given attempt, and the expiry is what makes a crashed worker's delivery claimable again
 * instead of being stuck in `in_flight` forever.
 */

export interface ClaimInput {
  deliveryId: string;
  /** This worker's id (WORKER_ID). Stored in `deliveries.lease_owner`. */
  workerId: string;
  /** Lease length in milliseconds (LEASE_MS, default 60 000). */
  leaseMs: number;
}

export interface ClaimedAttempt {
  /** `delivery_attempts.id` of the attempt row created by the claim. */
  attemptId: string;
  /** Lifetime attempt number = `deliveries.attempt_count` after the increment. */
  attemptNo: number;
  /** The delivery's current round (increments on replay, M3). */
  round: number;
  /** Attempts in the current round = `deliveries.round_attempts` after the increment. */
  roundAttempts: number;
  tenantId: string;
  leaseExpiresAt: Date;
}

interface ClaimedRow {
  tenant_id: string;
  attempt_count: number;
  round: number;
  round_attempts: number;
  lease_expires_at: Date;
}

/**
 * Claims the delivery for this worker and records the start of a new attempt, atomically.
 * Returns null when it cannot be claimed right now: another worker holds an unexpired lease, or the
 * delivery is not in a claimable state (delivered, dead, parked) or does not exist.
 */
export async function claimDelivery(pool: Pool, input: ClaimInput): Promise<ClaimedAttempt | null> {
  // ONE transaction: if the attempt insert (step 2) fails, the claim (step 1) is rolled back too, so
  // a delivery is never `in_flight` without an attempt row that says so.
  return withTransaction(pool, async (client) => {
    // 1. The claim is a single UPDATE. Why not "SELECT, check in JS, then UPDATE"? Between the SELECT
    //    and the UPDATE another worker could claim the same row. Here PostgreSQL locks the row: a second
    //    worker's UPDATE waits, re-checks the WHERE on the new row version (now in_flight with a fresh
    //    lease) and matches nothing. The lease uses the database clock, never the worker's.
    const [claimed] = await query<ClaimedRow>(
      client,
      `UPDATE deliveries
          SET status = 'in_flight',
              lease_owner = $2,
              lease_expires_at = now() + make_interval(secs => $3::double precision / 1000),
              attempt_count = attempt_count + 1,
              round_attempts = round_attempts + 1,
              defer_reason = NULL,  -- an attempt starts, so it is no longer "deferred"
              requeue_count = 0,    -- its message arrived: the reconciler's backoff starts again
              updated_at = now()
        WHERE id = $1
          AND (status IN ('pending', 'retrying')
               OR (status = 'in_flight' AND lease_expires_at < now()))  -- its worker crashed or hung
        RETURNING tenant_id, attempt_count, round, round_attempts, lease_expires_at`,
      [input.deliveryId, input.workerId, input.leaseMs],
    );
    if (!claimed) return null; // someone else has it, or it is delivered / dead / parked / unknown

    // 2. If we took over an EXPIRED lease, the crashed worker's attempt is still `in_flight`: close it
    //    as `lease_expired` (it counts as an attempt, so a payload that crashes workers cannot loop forever).
    await query(
      client,
      `UPDATE delivery_attempts
          SET outcome = 'lease_expired', error_class = 'lease_expired', finished_at = now()
        WHERE delivery_id = $1 AND outcome = 'in_flight'`,
      [input.deliveryId],
    );

    // 3. The attempt row, numbered by the new attempt_count. UNIQUE (delivery_id, attempt_no) is a
    //    second safety net: two attempts with the same number cannot exist.
    const [attempt] = await query<{ id: string }>(
      client,
      `INSERT INTO delivery_attempts (delivery_id, tenant_id, attempt_no, round, outcome)
       VALUES ($1, $2, $3, $4, 'in_flight')
       RETURNING id`,
      [input.deliveryId, claimed.tenant_id, claimed.attempt_count, claimed.round],
    );
    if (!attempt) throw new Error('delivery_attempts insert returned no row');

    return {
      attemptId: attempt.id,
      attemptNo: claimed.attempt_count,
      round: claimed.round,
      roundAttempts: claimed.round_attempts,
      tenantId: claimed.tenant_id,
      leaseExpiresAt: claimed.lease_expires_at,
    };
  });
}
