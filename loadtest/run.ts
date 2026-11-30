import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, version as osVersion } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { query } from '@hookrelay/core';
import { keepAwake, REPO_ROOT, waitFor } from '@hookrelay/e2e/src/processes';
import {
  configureHook,
  createEndpoint,
  createTenant,
  startStack,
  startWorker,
  stopStack,
  waitForGroupReady,
  type Stack,
} from '@hookrelay/e2e/src/stack';
import {
  deliveryStats,
  ingestStatsOf,
  markdownTable,
  parseArgs,
  powerSourceOf,
  type PowerSource,
  type IngestStats,
  type StepResult,
} from './src/report';

/**
 * The load test (BUILD_SPEC 10.4), run by hand:
 *
 *   pnpm loadtest                                   stepped ramp 25, 50, 100, 200, 400 events/s, 30 s each
 *   pnpm loadtest -- --steps=10,20 --duration=10    a quick try
 *
 * It builds the apps, starts the COMPILED api, mock receiver (50 ms per answer) and workers on a fresh
 * database `hookrelay_load`, and runs k6 (grafana/k6 in Docker) once per step. After each step it waits
 * until every delivery has arrived and reads the end-to-end latency from PostgreSQL. A single-laptop
 * run, not a production benchmark: the numbers go to docs/PERF.md with the machine they came from.
 */

const K6_IMAGE = 'grafana/k6:2.4.0';
const RECEIVER_LATENCY_MS = 50;
const exec = promisify(execFile);
const write = (text: string) => process.stdout.write(`${text}\n`);

async function docker(args: string[], timeoutMs = 600_000): Promise<string> {
  const { stdout } = await exec('docker', args, { cwd: REPO_ROOT, timeout: timeoutMs });
  return stdout.trim();
}

/** AC or battery right now (Windows only; a laptop on battery runs slower, see docs/PERF.md). */
async function powerSource(): Promise<PowerSource> {
  if (process.platform !== 'win32') return 'unknown';
  try {
    const { stdout } = await exec('powershell', [
      '-NoProfile',
      '-Command',
      '(Get-CimInstance Win32_Battery | Select-Object -First 1).BatteryStatus',
    ]);
    return powerSourceOf(stdout);
  } catch {
    return powerSourceOf(null);
  }
}

async function machine() {
  const [ncpu, mem, server] = (
    await docker(['info', '--format', '{{.NCPU}}|{{.MemTotal}}|{{.ServerVersion}}'])
  ).split('|');
  const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  return {
    cpu: cpus()[0]?.model.trim() ?? 'unknown',
    logicalCores: cpus().length,
    ram: gib(totalmem()),
    os: osVersion(),
    node: process.version,
    docker: `Docker ${server}, ${ncpu} CPUs and ${gib(Number(mem))} for the VM`,
  };
}

/** One k6 run in Docker; returns its summary. */
async function k6(
  stack: Stack,
  apiKey: string,
  env: Record<string, string>,
  resultsDir: string,
): Promise<IngestStats> {
  const port = new URL(stack.apiUrl).port;
  const vars = { API_URL: `http://host.docker.internal:${port}`, API_KEY: apiKey, ...env };
  await docker([
    'run',
    '--rm',
    '--add-host',
    'host.docker.internal:host-gateway',
    '-v',
    `${join(REPO_ROOT, 'loadtest')}:/scripts:ro`,
    '-v',
    `${resultsDir}:/results`,
    ...Object.entries(vars).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    K6_IMAGE,
    'run',
    '--quiet',
    '/scripts/ingest.js',
  ]);
  const file = join(resultsDir, `${env['STEP']}.json`);
  return ingestStatsOf(
    JSON.parse(readFileSync(file, 'utf8')) as Parameters<typeof ingestStatsOf>[0],
  );
}

async function main(): Promise<void> {
  const envFile = join(REPO_ROOT, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const options = parseArgs(process.argv.slice(2).filter((a) => a !== '--'));
  for (const app of ['api', 'worker', 'mock-receiver']) {
    if (!existsSync(join(REPO_ROOT, 'apps', app, 'dist', 'index.js'))) {
      throw new Error(`apps/${app}/dist is missing: run pnpm build first (pnpm loadtest does it)`);
    }
  }
  // A screen timeout puts the laptop into Modern Standby even on AC (two runs spoiled on 2026-11-30).
  const releaseAwake = keepAwake();
  const started = Date.now();
  const log = (line: string) =>
    write(`[${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s] ${line}`);

  // A laptop that goes to sleep freezes every process at once and the timings mean nothing
  // (docs/CHAOS.md finding 3). Notice it, and mark the result invalid.
  let suspendedMs = 0;
  let lastBeat = Date.now();
  const heartbeat = setInterval(() => {
    const gap = Date.now() - lastBeat;
    if (gap > 10_000) {
      suspendedMs += gap;
      log(
        `the machine was suspended for ${(gap / 1000).toFixed(0)} s (sleep?): this run is invalid`,
      );
    }
    lastBeat = Date.now();
  }, 1_000);
  heartbeat.unref();

  const host = await machine();
  const git = async (args: string[]) => (await exec('git', args, { cwd: REPO_ROOT })).stdout.trim();
  const commit = `${await git(['rev-parse', '--short', 'HEAD'])}${(await git(['status', '--porcelain', '--untracked-files=no'])) ? ' (with uncommitted changes)' : ''}`;
  const power: PowerSource[] = [await powerSource()];
  write(
    `\n== load test ==\ncommit ${commit}\npower ${power[0]}\n` +
      `${JSON.stringify(host, null, 2)}\n${JSON.stringify(options)}\n`,
  );
  if (power[0] === 'battery')
    write('WARNING: on battery. The CPU runs slower; plug in for comparable numbers.');
  const resultsDir = join(
    REPO_ROOT,
    'loadtest',
    'results',
    new Date().toISOString().replace(/[:.]/g, '-'),
  );
  mkdirSync(resultsDir, { recursive: true });

  log(`pulling ${K6_IMAGE} (once)`);
  await docker(['pull', '-q', K6_IMAGE]);

  log('starting the compiled api and mock receiver on a fresh database hookrelay_load');
  const stack = await startStack('load', { kind: 'load', built: true, logLevel: 'warn' });
  try {
    const tenant = await createTenant(stack, 'load');
    for (let i = 0; i < options.endpoints; i++) {
      const hook = `load-${i}`;
      const endpoint = await createEndpoint(stack, tenant, hook, {
        event_types: [`load.${i}`],
        // The test measures HookRelay, not the per-endpoint limit (10/s by default).
        rate_limit_per_sec: 1000,
        rate_limit_burst: 5000,
      });
      await configureHook(stack, hook, {
        secret: endpoint.signing_secret,
        mode: { type: 'latency', ms: RECEIVER_LATENCY_MS },
      });
    }
    log(`${options.endpoints} endpoints, receiver answers 200 after ${RECEIVER_LATENCY_MS} ms`);

    for (let i = 0; i < options.workers; i++) {
      // Production defaults, except the Kafka session timeout (startWorker: 10 s) and the outbox poll,
      // set back to its default 500 ms (the e2e tests use 100 ms).
      await startWorker(stack, `load-worker-${i + 1}`, { OUTBOX_POLL_MS: '500' });
    }
    const behind = await waitForGroupReady(stack, options.workers);
    log(
      `${options.workers} workers ready${behind > 0 ? ` (first skipped ${behind} old messages)` : ''}`,
    );

    // Warm-up, not measured: the first requests open TCP and PostgreSQL connections and run cold code
    // (the smoke run: /healthz p95 98 ms right after start).
    await k6(
      stack,
      tenant.key,
      {
        TARGET: 'events',
        STEP: 'warmup',
        RATE: '20',
        DURATION_S: '15',
        ENDPOINTS: String(options.endpoints),
      },
      resultsDir,
    );
    log('warm-up done (20 events/s for 15 s, not counted)');

    const floor = await k6(
      stack,
      tenant.key,
      { TARGET: 'healthz', STEP: 'healthz', RATE: '50', DURATION_S: '20' },
      resultsDir,
    );
    log(
      `GET /healthz at 50/s (the Docker -> host hop): p50 ${floor.p50Ms.toFixed(1)} ms, ` +
        `p95 ${floor.p95Ms.toFixed(1)} ms, p99 ${floor.p99Ms.toFixed(1)} ms`,
    );

    const rows: StepResult[] = [];
    for (const rate of options.steps) {
      const step = `rate-${rate}`;
      log(`step ${step}: ${rate} events/s for ${options.durationS} s`);
      const ingest = await k6(
        stack,
        tenant.key,
        {
          TARGET: 'events',
          STEP: step,
          RATE: String(rate),
          DURATION_S: String(options.durationS),
          ENDPOINTS: String(options.endpoints),
        },
        resultsDir,
      );
      log(
        `  ingest: ${ingest.requests} requests, ${ingest.ratePerS.toFixed(1)}/s, ${ingest.failed} failed, ` +
          `${ingest.dropped} dropped, p50 ${ingest.p50Ms.toFixed(1)} ms, p99 ${ingest.p99Ms.toFixed(1)} ms, ` +
          `statuses ${JSON.stringify(ingest.statuses)}`,
      );

      // Every delivery of this step must arrive before the next step starts, so steps do not mix.
      let lastLog = Date.now();
      await waitFor(
        `step ${step} to be delivered`,
        async () => {
          const [row] = await query<{ open: number }>(
            stack.db,
            `SELECT count(*)::int AS open FROM deliveries d JOIN events e ON e.id = d.event_id
              WHERE e.tenant_id = $1 AND e.payload->>'step' = $2 AND d.status <> 'delivered'`,
            [tenant.id, step],
          );
          if (Date.now() - lastLog > 10_000) {
            log(`  waiting: ${row?.open} deliveries not delivered yet`);
            lastLog = Date.now();
          }
          return row?.open === 0;
        },
        { timeoutMs: 900_000, intervalMs: 1_000, context: stack.logs },
      );
      const delivery = await deliveryStats(stack.db, tenant.id, step);
      log(
        `  delivered ${delivery.delivered}, e2e p50 ${delivery.p50S?.toFixed(2)} s, ` +
          `p99 ${delivery.p99S?.toFixed(2)} s, ${delivery.deliveredPerS?.toFixed(1)}/s, drain ${delivery.drainS?.toFixed(1)} s`,
      );
      rows.push({ targetRate: rate, ingest, delivery });
      power.push(await powerSource());
    }

    const table = markdownTable(rows);
    write(`\nResults\n\n${table}\n`);
    if (power.some((p) => p !== 'ac')) {
      write(
        `NOT COMPARABLE: power was ${power.join(', ')} (start, then after each step). Plug in and rerun.`,
      );
    }
    if (suspendedMs > 0) {
      write(
        `INVALID: the machine was suspended for ${(suspendedMs / 1000).toFixed(0)} s. Run it again.`,
      );
    }
    const file = join(resultsDir, 'result.json');
    writeFileSync(
      file,
      JSON.stringify(
        {
          date: new Date().toISOString(),
          valid: suspendedMs === 0,
          power,
          commit,
          host,
          options,
          k6: K6_IMAGE,
          healthz: floor,
          rows,
          table,
        },
        null,
        2,
      ),
    );
    write(`saved: ${file}`);
  } finally {
    await stopStack(stack);
    releaseAwake();
  }
}

// Ctrl+C: exit normally, so the child processes are killed (processes.ts does it on 'exit').
process.once('SIGINT', () => process.exit(130));

main().then(
  () => process.exit(0),
  (err: unknown) => {
    write(`load test failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(1);
  },
);
