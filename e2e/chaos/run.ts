import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { query } from '@hookrelay/core';
import {
  checkDeliveries,
  problemsOf,
  receiverReport,
  statusLine,
  waitUntilSettled,
} from '../src/chaos';
import { keepAwake, REPO_ROOT } from '../src/processes';
import { configureHook, createEndpoint, createTenant, startStack, stopStack } from '../src/stack';
import { SCENARIOS, type ChaosContext } from './scenarios';

/**
 * Chaos scripts (BUILD_SPEC 10.3), run by hand against the running compose stack:
 *
 *   pnpm chaos:kill-worker      SIGKILL a worker while it has deliveries in flight
 *   pnpm chaos:flush-redis      delete every Redis key while deliveries wait for a retry
 *   pnpm chaos:restart-kafka    restart the Kafka container while events keep coming in
 *
 * Each run starts its own api, mock receiver and workers on a fresh database `hookrelay_chaos` (never
 * the dev or test data), prints what should happen, injects the fault, waits until every delivery is
 * delivered or dead, and checks the database: nothing lost, nothing sent twice by our own record, no
 * open attempts. Exit code 0 = every promise held. Results go in docs/CHAOS.md.
 */

const write = (text: string) => process.stdout.write(`${text}\n`);

async function main(): Promise<number> {
  const envFile = join(REPO_ROOT, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const name = process.argv[2];
  const scenario = SCENARIOS.find((s) => s.name === name);
  if (!scenario) {
    write(`usage: pnpm chaos:<${SCENARIOS.map((s) => s.name).join('|')}>`);
    return 2;
  }

  write(`\n== chaos: ${scenario.name} ==\n${scenario.title}\n\nWhat should happen:`);
  for (const line of scenario.expect) write(`  - ${line}`);
  write('');

  // A screen timeout puts the laptop into Modern Standby even on AC: keep it awake while we run.
  const releaseAwake = keepAwake();
  const started = Date.now();
  const log = (line: string) =>
    write(`[${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s] ${line}`);

  // A laptop that goes to sleep freezes every process at once; timeouts then fire late and the run
  // means nothing (seen on the first kill-worker run: 16 min of Modern Standby). Detect it.
  let suspendedMs = 0;
  let lastBeat = Date.now();
  const heartbeat = setInterval(() => {
    const gap = Date.now() - lastBeat;
    if (gap > 10_000) {
      suspendedMs += gap;
      log(`the machine was suspended for ${(gap / 1000).toFixed(0)} s (sleep?)`);
    }
    lastBeat = Date.now();
  }, 1_000);
  heartbeat.unref();

  log('starting api and mock receiver on a fresh database hookrelay_chaos');
  const stack = await startStack(`chaos-${scenario.name}`, { kind: 'chaos' });
  try {
    const tenant = await createTenant(stack, `chaos ${scenario.name}`);
    const endpoints: ChaosContext['endpoints'] = [];
    for (let i = 0; i < scenario.endpoints; i++) {
      const hook = `${scenario.name}-${i}`;
      const endpoint = await createEndpoint(stack, tenant, hook);
      await configureHook(stack, hook, { secret: endpoint.signing_secret, mode: scenario.mode });
      endpoints.push({ id: endpoint.id, hook });
    }
    log(
      `${endpoints.length} endpoints on the mock receiver, mode ${JSON.stringify(scenario.mode)}`,
    );

    const ctx: ChaosContext = { stack, tenant, endpoints, log };
    const result = await scenario.run(ctx);
    const expected = {
      events: result.accepted,
      deliveries: result.accepted * endpoints.length,
    };

    log('waiting until every delivery is delivered or dead');
    const settled = await waitUntilSettled(stack.db, tenant.id, {
      expectedDeliveries: expected.deliveries,
      timeoutMs: scenario.settleTimeoutMs,
      onProgress: (byStatus) => log(statusLine(byStatus)),
    });
    const settledAfter = Date.now() - result.faultAt;

    const report = {
      ...(await checkDeliveries(stack.db, tenant.id)),
      receiver: await receiverReport(stack.receiverUrl),
    };
    const outbox = await query<{ reason: string; n: number }>(
      stack.db,
      `SELECT payload->>'reason' AS reason, count(*)::int AS n FROM outbox GROUP BY 1 ORDER BY 2 DESC`,
    );
    const problems = [
      ...(suspendedMs > 0
        ? [
            `the machine was suspended for ${(suspendedMs / 1000).toFixed(0)} s during the run: ` +
              'the timings are meaningless, run it again with the laptop awake',
          ]
        : []),
      ...(settled ? [] : [`not settled within ${scenario.settleTimeoutMs / 1000} s`]),
      ...problemsOf(report, expected),
      ...((await result.verify?.()) ?? []),
    ];

    const rows: [string, string][] = [
      ...result.facts,
      ['events in the database', `${report.events} (accepted ${expected.events})`],
      ['deliveries', `${statusLine(report.byStatus)} (expected ${expected.deliveries})`],
      [
        'attempts',
        Object.entries(report.attemptsByOutcome)
          .map(([outcome, n]) => `${outcome} ${n}`)
          .join(' · '),
      ],
      [
        'Kafka messages (outbox rows)',
        outbox.map((r) => `${r.reason} ${r.n}`).join(' · ') +
          ` = ${outbox.reduce((sum, r) => sum + r.n, 0)} for ${report.deliveries} deliveries`,
      ],
      [
        'receiver',
        `${report.receiver.received} requests, ${report.receiver.processed} distinct webhook-ids answered 2xx`,
      ],
      ['settled', settled ? `${(settledAfter / 1000).toFixed(1)} s after the fault` : 'NO'],
    ];
    const width = Math.max(...rows.map(([label]) => label.length));
    write('\nResult');
    for (const [label, value] of rows) write(`  ${label.padEnd(width)}  ${value}`);
    write('');

    if (problems.length === 0) {
      write(
        'PASS: every delivery ended delivered or dead, none was sent twice by our own record, ' +
          'no attempt was left open.',
      );
      return 0;
    }
    write('FAIL:');
    for (const p of problems) write(`  - ${p}`);
    write(`\nLast log lines:\n${stack.logs()}`);
    return 1;
  } finally {
    await stopStack(stack);
    releaseAwake();
  }
}

// Ctrl+C: exit normally, so the child processes are killed (processes.ts does it on 'exit').
process.once('SIGINT', () => process.exit(130));

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    write(`chaos run failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(1);
  },
);
