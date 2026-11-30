import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { query, retryQueueDepth } from '@hookrelay/core';
import { composeFileFor } from '../src/chaos';
import { REPO_ROOT, waitFor, type AppProcess } from '../src/processes';
import {
  configureHook,
  flushRedis,
  startWorker,
  waitForGroupReady,
  type Stack,
  type Tenant,
} from '../src/stack';

/**
 * The three chaos scenarios of BUILD_SPEC 10.3. Each one starts its workers, sends events, injects ONE
 * fault and returns; the runner (run.ts) then waits until every delivery is delivered or dead and
 * checks the database. `expect` is printed before the run: what should happen, and why.
 */

export interface ChaosContext {
  stack: Stack;
  tenant: Tenant;
  endpoints: { id: string; hook: string }[];
  /** Prints a line with the seconds since the run started. */
  log: (line: string) => void;
}

export interface ScenarioResult {
  /** Events the API answered 202 for. */
  accepted: number;
  /** When the fault was injected (Date.now()), to time the recovery. */
  faultAt: number;
  /** Extra lines for the result table. */
  facts: [label: string, value: string][];
  /** Scenario-specific checks, run after everything settled. Returns problems (empty = fine). */
  verify?: () => Promise<string[]>;
}

export interface Scenario {
  name: string;
  title: string;
  expect: string[];
  endpoints: number;
  /** The mock receiver's mode for every endpoint at the start. */
  mode: Record<string, unknown>;
  settleTimeoutMs: number;
  run: (ctx: ChaosContext) => Promise<ScenarioResult>;
}

/** Short timings, so a run takes a minute, not an hour. Same code paths as production. */
const FAST_WORKER: Record<string, string> = {
  LEASE_MS: '5000',
  RETRY_BASE_MS: '1000',
  RETRY_CAP_MS: '8000',
  RETRY_MAX_ATTEMPTS: '10',
  SCHEDULER_POLL_MS: '200',
  RECONCILER_INTERVAL_MS: '1000',
  RECONCILE_RETRY_GRACE_MS: '3000',
  RECONCILE_PENDING_GRACE_MS: '15000',
  BREAKER_COOLDOWN_MS: '3000',
  BREAKER_MAX_COOLDOWN_MS: '10000',
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

// ---------- sending events ----------

interface IngestStats {
  accepted: number;
  /** Non-202 answers and client errors, by status code (or "error"). */
  failed: Record<string, number>;
  latenciesMs: number[];
}

async function sendOne(ctx: ChaosContext, i: number, stats: IngestStats): Promise<void> {
  const started = performance.now();
  try {
    const res = await fetch(`${ctx.stack.apiUrl}/v1/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.tenant.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'order.created', payload: { order_id: `ord_${i}` } }),
      signal: AbortSignal.timeout(10_000),
    });
    await res.text();
    if (res.status === 202) stats.accepted += 1;
    else stats.failed[String(res.status)] = (stats.failed[String(res.status)] ?? 0) + 1;
  } catch {
    stats.failed['error'] = (stats.failed['error'] ?? 0) + 1;
  } finally {
    stats.latenciesMs.push(performance.now() - started);
  }
}

/** `count` events, `concurrency` requests at a time, as fast as the API answers. */
async function sendBurst(ctx: ChaosContext, count: number, concurrency: number) {
  const stats: IngestStats = { accepted: 0, failed: {}, latenciesMs: [] };
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < count) await sendOne(ctx, next++, stats);
    }),
  );
  return stats;
}

/** A steady stream: `perSecond` events every second for `durationS` seconds. */
async function sendSteady(ctx: ChaosContext, perSecond: number, durationS: number) {
  const stats: IngestStats = { accepted: 0, failed: {}, latenciesMs: [] };
  const start = Date.now();
  const inFlight: Promise<void>[] = [];
  for (let i = 0; i < perSecond * durationS; i++) {
    const wait = start + (i * 1000) / perSecond - Date.now();
    if (wait > 0) await sleep(wait);
    inFlight.push(sendOne(ctx, i, stats));
  }
  await Promise.all(inFlight);
  return stats;
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
}

function failedText(failed: Record<string, number>): string {
  const entries = Object.entries(failed);
  return entries.length === 0 ? '0' : entries.map(([code, n]) => `${code} x${n}`).join(', ');
}

// ---------- database and Redis helpers ----------

async function statusCounts(ctx: ChaosContext): Promise<Record<string, number>> {
  const rows = await query<{ status: string; n: number }>(
    ctx.stack.db,
    `SELECT status, count(*)::int AS n FROM deliveries WHERE tenant_id = $1 GROUP BY status`,
    [ctx.tenant.id],
  );
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

async function idsWhere(ctx: ChaosContext, condition: string, params: unknown[] = []) {
  const rows = await query<{ id: string }>(
    ctx.stack.db,
    `SELECT id FROM deliveries WHERE tenant_id = $1 AND ${condition} ORDER BY id`,
    [ctx.tenant.id, ...params],
  );
  return rows.map((r) => r.id);
}

/** This run's Redis keys by kind: retry schedule entries, breakers (and how many open), buckets. */
async function redisSnapshot(stack: Stack) {
  const prefix = stack.appEnv['REDIS_KEY_PREFIX'] ?? '';
  const keys = (await stack.redis.keys('*')).map((k) => k.slice(prefix.length));
  const breakers = keys.filter((k) => k.startsWith('cb:'));
  const states = await Promise.all(breakers.map((k) => stack.redis.hget(k, 'state')));
  return {
    keys: keys.length,
    scheduled: await retryQueueDepth(stack.redis),
    breakers: breakers.length,
    breakersOpen: states.filter((s) => s !== null && s !== 'closed').length,
    buckets: keys.filter((k) => k.startsWith('rl:')).length,
  };
}

/**
 * Starts the workers, then waits until their group is stable and has nothing old left to read, so
 * the measured part of the run starts clean (no rebalance, no backlog from an earlier run).
 */
async function startWorkers(
  ctx: ChaosContext,
  ids: string[],
  env: Record<string, string>,
): Promise<AppProcess[]> {
  const workers: AppProcess[] = [];
  for (const id of ids) workers.push(await startWorker(ctx.stack, id, env));
  const behind = await waitForGroupReady(ctx.stack, ids.length);
  ctx.log(
    `${ids.join(' and ')} running, consumer group stable` +
      (behind > 0 ? ` (first skipped ${behind} old messages left by an earlier run)` : ''),
  );
  return workers;
}

async function setMode(ctx: ChaosContext, mode: Record<string, unknown>): Promise<void> {
  await Promise.all(ctx.endpoints.map((e) => configureHook(ctx.stack, e.hook, { mode })));
}

// ---------- Docker ----------

const exec = promisify(execFile);

async function docker(args: string[]): Promise<string> {
  const { stdout } = await exec('docker', args, { cwd: REPO_ROOT, timeout: 180_000 });
  return stdout.trim();
}

async function kafkaHealth(composeFile: string): Promise<string> {
  const id = await docker(['compose', '-f', composeFile, 'ps', '-q', 'kafka']).catch(() => '');
  if (!id) return 'not running';
  return docker(['inspect', '-f', '{{.State.Health.Status}}', id]).catch(() => 'unknown');
}

// ---------- the scenarios ----------

const killWorker: Scenario = {
  name: 'kill-worker',
  title: 'Kill a worker (SIGKILL) while it has deliveries in flight',
  expect: [
    'Workers A and B share the 6 partitions of deliveries.v1. A is killed while it is sending.',
    "A's in-flight deliveries keep their lease (LEASE_MS 5 s): nobody may send them before it runs out.",
    "After the session timeout (10 s) Kafka gives A's partitions to B, which re-reads A's uncommitted messages and skips the ones already done.",
    'Each orphaned attempt is closed as lease_expired (it counts) and the delivery is sent again.',
    'Every delivery ends delivered. The receiver may see a webhook-id twice (A crashed after sending) and dedupes it.',
  ],
  endpoints: 12,
  mode: { type: 'latency', ms: 300 },
  settleTimeoutMs: 180_000,
  async run(ctx) {
    const [workerA] = await startWorkers(ctx, ['chaos-worker-a', 'chaos-worker-b'], FAST_WORKER);
    if (!workerA) throw new Error('worker A did not start');
    // 25 events x 12 endpoints = 300 deliveries (about 15 s of work for two workers).
    const events = 25;
    ctx.log(`sending ${events} events`);
    const sending = sendBurst(ctx, events, 8);

    // Crash A when a quarter is delivered AND A is in the middle of sending something.
    const busy = await waitFor(
      'a quarter delivered while worker A is sending',
      async () => {
        const delivered = (await statusCounts(ctx))['delivered'] ?? 0;
        const onA = await idsWhere(ctx, `status = 'in_flight' AND lease_owner = 'chaos-worker-a'`);
        return delivered >= (events * ctx.endpoints.length) / 4 && onA.length > 0;
      },
      { timeoutMs: 90_000, intervalMs: 100 },
    ).catch(() => false);
    await workerA.kill();
    const faultAt = Date.now();
    // Read AFTER the kill: these leases can only be released by expiry now.
    const orphaned = await idsWhere(ctx, `status = 'in_flight' AND lease_owner = 'chaos-worker-a'`);
    ctx.log(
      `killed worker A (SIGKILL): ${orphaned.length} deliveries were in flight on it` +
        (busy ? '' : ' (A never had work in flight; partition assignment?)'),
    );
    const ingest = await sending;
    return {
      accepted: ingest.accepted,
      faultAt,
      facts: [
        ['ingest', `${ingest.accepted} accepted, failed: ${failedText(ingest.failed)}`],
        ['orphaned by the kill', String(orphaned.length)],
      ],
      async verify() {
        const problems: string[] = [];
        if (orphaned.length === 0)
          problems.push('nothing was in flight on A: the crash proved little');
        for (const id of orphaned) {
          const [row] = await query<{ status: string; closed: boolean }>(
            ctx.stack.db,
            `SELECT d.status, EXISTS (SELECT 1 FROM delivery_attempts a
                                       WHERE a.delivery_id = d.id AND a.outcome = 'lease_expired') AS closed
               FROM deliveries d WHERE d.id = $1`,
            [id],
          );
          if (row?.status !== 'delivered' || !row.closed) {
            problems.push(
              `orphaned delivery ${id}: status ${row?.status}, lease_expired attempt: ${row?.closed}`,
            );
          }
        }
        return problems;
      },
    };
  },
};

const flushRedisScenario: Scenario = {
  name: 'flush-redis',
  title: 'Flush Redis while every delivery waits for a retry',
  expect: [
    'The receiver answers 500: every delivery fails and waits in the Redis retry schedule; breakers open and defer the rest.',
    "Then the receiver recovers and ALL of this run's Redis keys are deleted: retry schedule, breakers, rate-limit buckets.",
    'Redis only holds timing. PostgreSQL still knows that each delivery is retrying, and since when it is due.',
    'The reconciler finds the overdue retrying rows (grace 3 s) and re-enqueues them through the outbox (reason "reconcile").',
    'Breakers start closed and buckets full again. Every delivery ends delivered; none is sent twice.',
  ],
  endpoints: 6,
  mode: { type: 'fail_500' },
  settleTimeoutMs: 180_000,
  async run(ctx) {
    await startWorkers(ctx, ['chaos-worker'], {
      ...FAST_WORKER,
      // Long enough waits that the flush hits deliveries sitting in the schedule.
      RETRY_BASE_MS: '2000',
      RETRY_CAP_MS: '16000',
      RETRY_MAX_ATTEMPTS: '12',
      BREAKER_COOLDOWN_MS: '8000',
      BREAKER_MAX_COOLDOWN_MS: '16000',
    });
    // 20 events x 6 endpoints = 120 deliveries.
    ctx.log('sending 20 events to endpoints that answer 500');
    const ingest = await sendBurst(ctx, 20, 8);
    const expected = ingest.accepted * ctx.endpoints.length;

    // All wait as `retrying` (failed, or deferred by an open breaker), most in the Redis schedule (a few
    // are always on their way: popped and re-sent, or deferred again by a half-open breaker).
    await waitFor(
      'every delivery to wait for a retry, most of them in the Redis schedule',
      async () => {
        const retrying = (await statusCounts(ctx))['retrying'] ?? 0;
        const scheduled = await retryQueueDepth(ctx.stack.redis);
        return retrying === expected && scheduled >= 0.8 * retrying;
      },
      { timeoutMs: 90_000, intervalMs: 200 },
    );
    const before = await redisSnapshot(ctx.stack);
    ctx.log(
      `before the flush: ${before.scheduled} retries scheduled, ${before.breakersOpen} of ` +
        `${before.breakers} breakers open, ${before.buckets} rate-limit buckets`,
    );

    await setMode(ctx, { type: 'ok' });
    const deleted = await flushRedis(ctx.stack);
    const faultAt = Date.now();
    const stranded = await idsWhere(ctx, `status = 'retrying'`);
    const after = await redisSnapshot(ctx.stack);
    ctx.log(
      `receiver answers 200 again; deleted ${deleted} Redis keys (schedule now ${after.scheduled}); ` +
        `${stranded.length} retrying deliveries have no schedule entry`,
    );
    return {
      accepted: ingest.accepted,
      faultAt,
      facts: [
        ['ingest', `${ingest.accepted} accepted, failed: ${failedText(ingest.failed)}`],
        [
          'Redis before the flush',
          `${before.scheduled} scheduled retries, ${before.breakersOpen}/${before.breakers} breakers open, ${before.buckets} buckets`,
        ],
        [
          'stranded by the flush',
          `${stranded.length} retrying deliveries without a schedule entry`,
        ],
      ],
      async verify() {
        const [row] = await query<{ n: number }>(
          ctx.stack.db,
          `SELECT count(*)::int AS n FROM outbox WHERE payload->>'reason' = 'reconcile'`,
        );
        return (row?.n ?? 0) > 0 || stranded.length === 0
          ? []
          : ['the reconciler re-enqueued nothing, so who delivered the stranded rows?'];
      },
    };
  },
};

const restartKafka: Scenario = {
  name: 'restart-kafka',
  title: 'Restart the Kafka broker while events keep coming in',
  expect: [
    '2 events per second for 40 s (12 deliveries per second: the workers keep up). After 8 s the Kafka container is restarted (docker compose restart kafka).',
    'Ingest does not need Kafka: the event, its deliveries and the outbox rows are one PostgreSQL transaction, so the API keeps answering 202.',
    'While Kafka is down the outbox relay cannot publish and the backlog grows. Pending rows older than 15 s are re-enqueued by the reconciler (extra messages, on purpose).',
    'When Kafka is back the relay publishes the backlog, the workers reconnect and catch up.',
    'Duplicate messages are skipped by the status and lease checks: every delivery ends delivered with one successful attempt.',
  ],
  endpoints: 6,
  mode: { type: 'latency', ms: 50 },
  settleTimeoutMs: 300_000,
  async run(ctx) {
    const composeFile = composeFileFor(
      ctx.stack.appEnv['KAFKA_BROKERS'] ?? '',
      process.env['CHAOS_COMPOSE_FILE'],
    );
    const health = await kafkaHealth(composeFile);
    if (health !== 'healthy') {
      throw new Error(`Kafka of ${composeFile} is "${health}". Start the stack first.`);
    }
    ctx.log(
      `Kafka of ${composeFile} is healthy. Other processes using it will see the outage too.`,
    );
    await startWorkers(ctx, ['chaos-worker-a', 'chaos-worker-b'], FAST_WORKER);

    let sampling = true;
    let backlogPeak = 0;
    const sampler = (async () => {
      while (sampling) {
        const [row] = await query<{ n: number }>(
          ctx.stack.db,
          `SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL`,
        ).catch(() => [{ n: 0 }]);
        backlogPeak = Math.max(backlogPeak, row?.n ?? 0);
        await sleep(500);
      }
    })();

    // Below what the workers can deliver, so the backlog at the end comes from the outage alone (a
    // first run at 10 events/s = 60 deliveries/s outran the workers and measured the load instead).
    ctx.log('sending 2 events per second for 40 s');
    const sending = sendSteady(ctx, 2, 40);
    await sleep(8_000);

    ctx.log(`restarting Kafka (docker compose -f ${composeFile} restart kafka)`);
    const faultAt = Date.now();
    await docker(['compose', '-f', composeFile, 'restart', 'kafka']);
    const restartedAfter = Date.now() - faultAt;
    ctx.log(`restart command returned after ${seconds(restartedAfter)}; waiting for "healthy"`);
    await waitFor(
      'Kafka to be healthy',
      async () => (await kafkaHealth(composeFile)) === 'healthy',
      {
        timeoutMs: 180_000,
        intervalMs: 1_000,
      },
    );
    const healthyAfter = Date.now() - faultAt;
    ctx.log(`Kafka healthy again ${seconds(healthyAfter)} after the restart began`);

    const ingest = await sending;
    sampling = false;
    await sampler;
    const failedCount = Object.values(ingest.failed).reduce((sum, n) => sum + n, 0);
    const ms = (p: number) => `${percentile(ingest.latenciesMs, p).toFixed(0)} ms`;
    return {
      accepted: ingest.accepted,
      faultAt,
      facts: [
        ['ingest', `${ingest.accepted} accepted, failed: ${failedText(ingest.failed)}`],
        ['ingest latency', `p50 ${ms(50)} · p95 ${ms(95)} · p99 ${ms(99)} · max ${ms(100)}`],
        [
          'Kafka outage',
          `restart took ${seconds(restartedAfter)}, healthy after ${seconds(healthyAfter)} (health checks run every 10 s, so this is an upper bound)`,
        ],
        ['outbox backlog peak', `${backlogPeak} unpublished messages`],
      ],
      async verify() {
        return failedCount === 0
          ? []
          : [
              `${failedCount} ingest requests failed during the Kafka restart: ${failedText(ingest.failed)}`,
            ];
      },
    };
  },
};

export const SCENARIOS: Scenario[] = [killWorker, flushRedisScenario, restartKafka];
