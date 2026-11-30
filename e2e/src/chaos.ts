import { query, type Pool } from '@hookrelay/core';

/**
 * The verdict of a chaos run (BUILD_SPEC 10.3). After a fault (a worker killed, Redis flushed, Kafka
 * restarted) HookRelay promises that:
 *   - no accepted event and no delivery is lost: every delivery ends `delivered` or `dead`;
 *   - nothing is sent twice BY OUR OWN RECORD: at most one successful attempt per delivery and round,
 *     and the attempt rows number exactly 1..attempt_count (none lost, none counted twice);
 *   - no attempt is left open (`in_flight`) on a finished delivery.
 * The receiver may still see the same webhook-id more than once (at-least-once delivery: a crash
 * after its 2xx but before we recorded it). That is expected and is why receivers dedupe.
 */

export const FINAL_STATUSES = ['delivered', 'dead'] as const;

export interface DatabaseReport {
  events: number;
  deliveries: number;
  byStatus: Record<string, number>;
  attemptsByOutcome: Record<string, number>;
  /** Deliveries that are not delivered or dead. */
  unfinished: string[];
  /** Deliveries with two or more successful attempts in the same round. */
  doubleSuccess: string[];
  /** Deliveries whose attempt rows do not number exactly 1..attempt_count. */
  badNumbering: string[];
  /** Finished deliveries that still have an attempt marked in_flight. */
  openAttempts: string[];
}

/** What the mock receiver saw: requests in total, and webhook-ids it answered 2xx (deduped). */
export interface ReceiverReport {
  received: number;
  processed: number;
}

export interface SettledReport extends DatabaseReport {
  receiver: ReceiverReport | null;
}

const countsOf = (rows: { key: string; n: number }[]): Record<string, number> =>
  Object.fromEntries(rows.map((r) => [r.key, r.n]));

const idsOf = (rows: { id: string }[]): string[] => rows.map((r) => r.id);

/** Reads one tenant's events, deliveries and attempts and checks the promises above. */
export async function checkDeliveries(pool: Pool, tenantId: string): Promise<DatabaseReport> {
  const [events] = await query<{ n: number }>(
    pool,
    `SELECT count(*)::int AS n FROM events WHERE tenant_id = $1`,
    [tenantId],
  );
  const byStatus = await query<{ key: string; n: number }>(
    pool,
    `SELECT status AS key, count(*)::int AS n FROM deliveries WHERE tenant_id = $1 GROUP BY status`,
    [tenantId],
  );
  const byOutcome = await query<{ key: string; n: number }>(
    pool,
    `SELECT outcome AS key, count(*)::int AS n FROM delivery_attempts WHERE tenant_id = $1
      GROUP BY outcome`,
    [tenantId],
  );
  const unfinished = await query<{ id: string }>(
    pool,
    `SELECT id FROM deliveries WHERE tenant_id = $1 AND status <> ALL ($2::text[]) ORDER BY id`,
    [tenantId, [...FINAL_STATUSES]],
  );
  const doubleSuccess = await query<{ id: string }>(
    pool,
    `SELECT DISTINCT delivery_id AS id FROM delivery_attempts
      WHERE tenant_id = $1 AND outcome = 'success'
      GROUP BY delivery_id, round HAVING count(*) > 1
      ORDER BY id`,
    [tenantId],
  );
  // UNIQUE (delivery_id, attempt_no) already forbids two rows with one number. Here: count = max =
  // attempt_count and min = 1 means the rows are exactly 1..attempt_count (no gap, none uncounted).
  const badNumbering = await query<{ id: string }>(
    pool,
    `SELECT d.id FROM deliveries d
       LEFT JOIN delivery_attempts a ON a.delivery_id = d.id
      WHERE d.tenant_id = $1
      GROUP BY d.id, d.attempt_count
     HAVING count(a.id) <> d.attempt_count
         OR coalesce(max(a.attempt_no), 0) <> d.attempt_count
         OR coalesce(min(a.attempt_no), 1) <> 1
      ORDER BY d.id`,
    [tenantId],
  );
  const openAttempts = await query<{ id: string }>(
    pool,
    `SELECT DISTINCT a.delivery_id AS id FROM delivery_attempts a
       JOIN deliveries d ON d.id = a.delivery_id
      WHERE a.tenant_id = $1 AND a.outcome = 'in_flight' AND d.status = ANY ($2::text[])
      ORDER BY id`,
    [tenantId, [...FINAL_STATUSES]],
  );
  const statusCounts = countsOf(byStatus);
  return {
    events: events?.n ?? 0,
    deliveries: Object.values(statusCounts).reduce((sum, n) => sum + n, 0),
    byStatus: statusCounts,
    attemptsByOutcome: countsOf(byOutcome),
    unfinished: idsOf(unfinished),
    doubleSuccess: idsOf(doubleSuccess),
    badNumbering: idsOf(badNumbering),
    openAttempts: idsOf(openAttempts),
  };
}

/** Sums the mock receiver's counters over all hooks. */
export async function receiverReport(receiverUrl: string): Promise<ReceiverReport> {
  const res = await fetch(`${receiverUrl}/control/hooks`);
  const body = (await res.json()) as { hooks: { received: number; processed: number }[] };
  return {
    received: body.hooks.reduce((sum, h) => sum + h.received, 0),
    processed: body.hooks.reduce((sum, h) => sum + h.processed, 0),
  };
}

const MAX_IDS_SHOWN = 5;

function idList(ids: string[]): string {
  const shown = ids.slice(0, MAX_IDS_SHOWN).join(', ');
  return ids.length > MAX_IDS_SHOWN ? `${shown} (+${ids.length - MAX_IDS_SHOWN} more)` : shown;
}

/** "1 delivery has" / "2 deliveries have". */
function deliveriesHave(n: number, prefix = ''): string {
  return n === 1 ? `1 ${prefix}delivery has` : `${n} ${prefix}deliveries have`;
}

/** Every broken promise as one readable line; empty when the run is clean. */
export function problemsOf(
  report: SettledReport,
  expected: { events: number; deliveries: number },
): string[] {
  const problems: string[] = [];
  if (report.events !== expected.events) {
    problems.push(
      `the API accepted ${expected.events} events but the database has ${report.events} ` +
        (report.events < expected.events
          ? '(an event was lost)'
          : '(an event was stored although the API reported an error)'),
    );
  }
  if (report.deliveries !== expected.deliveries) {
    problems.push(
      `expected ${expected.deliveries} deliveries, found ${report.deliveries} ` +
        (report.deliveries < expected.deliveries
          ? '(fan-out lost a delivery)'
          : '(fan-out made too many)'),
    );
  }
  if (report.unfinished.length > 0) {
    const open = Object.entries(report.byStatus)
      .filter(([status]) => !(FINAL_STATUSES as readonly string[]).includes(status))
      .map(([status, n]) => `${status} ${n}`)
      .join(', ');
    const n = report.unfinished.length;
    problems.push(
      `${n === 1 ? '1 delivery' : `${n} deliveries`} never reached delivered or dead (${open}): ` +
        idList(report.unfinished),
    );
  }
  if (report.doubleSuccess.length > 0) {
    problems.push(
      `${deliveriesHave(report.doubleSuccess.length)} two successful attempts in one round ` +
        `(sent twice by our own record): ${idList(report.doubleSuccess)}`,
    );
  }
  if (report.badNumbering.length > 0) {
    problems.push(
      `${deliveriesHave(report.badNumbering.length)} attempt rows that do not number ` +
        `1..attempt_count: ${idList(report.badNumbering)}`,
    );
  }
  if (report.openAttempts.length > 0) {
    const n = report.openAttempts.length;
    problems.push(
      `${n === 1 ? '1 finished delivery still has' : `${n} finished deliveries still have`} ` +
        `an attempt marked in_flight: ${idList(report.openAttempts)}`,
    );
  }
  const delivered = report.byStatus['delivered'] ?? 0;
  if (report.receiver && report.receiver.processed !== delivered) {
    problems.push(
      `the receiver processed ${report.receiver.processed} webhook-ids but HookRelay recorded ` +
        `${delivered} deliveries as delivered`,
    );
  }
  return problems;
}

/** "delivered 120 · in_flight 6 · pending 110", in a fixed order. */
export function statusLine(byStatus: Record<string, number>): string {
  const order = ['delivered', 'dead', 'in_flight', 'retrying', 'pending', 'parked'];
  return Object.entries(byStatus)
    .sort(([a], [b]) => order.indexOf(a) - order.indexOf(b))
    .map(([status, n]) => `${status} ${n}`)
    .join(' · ');
}

/**
 * Polls until `expectedDeliveries` rows exist and all are delivered or dead, or the time is up.
 * Prints a status line every few seconds, so a stuck run is visible while it happens.
 */
export async function waitUntilSettled(
  pool: Pool,
  tenantId: string,
  options: {
    expectedDeliveries: number;
    timeoutMs: number;
    onProgress?: (byStatus: Record<string, number>) => void;
    progressEveryMs?: number;
  },
): Promise<boolean> {
  const deadline = Date.now() + options.timeoutMs;
  let lastProgress = 0;
  for (;;) {
    const rows = await query<{ key: string; n: number }>(
      pool,
      `SELECT status AS key, count(*)::int AS n FROM deliveries WHERE tenant_id = $1 GROUP BY status`,
      [tenantId],
    );
    const byStatus = countsOf(rows);
    const total = Object.values(byStatus).reduce((sum, n) => sum + n, 0);
    const finished = FINAL_STATUSES.reduce((sum, s) => sum + (byStatus[s] ?? 0), 0);
    if (Date.now() - lastProgress >= (options.progressEveryMs ?? 5_000)) {
      options.onProgress?.(byStatus);
      lastProgress = Date.now();
    }
    if (total >= options.expectedDeliveries && finished === total) {
      options.onProgress?.(byStatus);
      return true;
    }
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
}

/**
 * Which compose file runs the stack the brokers belong to: the test stack publishes Kafka on 59094,
 * the dev stack on KAFKA_HOST_PORT (9094 by default). CHAOS_COMPOSE_FILE overrides the guess.
 */
export function composeFileFor(brokers: string, override?: string): string {
  if (override) return override;
  return brokers.split(',').some((b) => b.trim().endsWith(':59094'))
    ? 'docker-compose.test.yml'
    : 'docker-compose.yml';
}
