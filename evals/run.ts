import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPool, createRedis, type LlmClient } from '@hookrelay/core';
import { AnthropicLlmClient, type Effort } from '@hookrelay/api/agent';
import { runScenario } from './src/harness';
import { loadScenarios } from './src/scenario';
import { markdownTable, summarize, type ScenarioScore } from './src/score';

/**
 * The agent eval suite (BUILD_SPEC 7.6).
 *
 *   pnpm eval         every scenario with its scripted policy (FakeLlmClient). Free, deterministic,
 *                     runs in CI. Tests the harness, tools, guardrails and scoring, NOT model quality.
 *   pnpm eval:live    every scenario with the real model from LLM_MODEL / LLM_API_KEY. Costs money
 *                     (set a spend limit in the provider console). Record the results in docs/EVALS.md.
 *   ... -- --only=receiver_503_outage    one scenario
 *
 * Needs PostgreSQL (TEST_DATABASE_URL, else DATABASE_URL; migrated) and Redis (REDIS_URL).
 */
async function main(): Promise<void> {
  const root = join(__dirname, '..');
  if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
  const live = process.argv.includes('--live');
  const only = process.argv.find((a) => a.startsWith('--only='))?.slice('--only='.length);

  const databaseUrl = process.env['TEST_DATABASE_URL'] || process.env['DATABASE_URL'];
  const redisUrl = process.env['REDIS_URL'];
  if (!databaseUrl || !redisUrl)
    throw new Error('DATABASE_URL (or TEST_DATABASE_URL) and REDIS_URL must be set');

  let llm: LlmClient | 'fake' = 'fake';
  if (live) {
    const apiKey = process.env['LLM_API_KEY'] ?? '';
    const model = process.env['LLM_MODEL'] ?? '';
    if (!apiKey || !model) throw new Error('pnpm eval:live needs LLM_API_KEY and LLM_MODEL');
    llm = new AnthropicLlmClient({
      apiKey,
      model,
      effort: (process.env['LLM_EFFORT'] ?? '') as Effort | '',
    });
  }

  const scenarios = loadScenarios().filter((s) => !only || s.name === only);
  const pool = createPool(databaseUrl, { applicationName: 'hookrelay-eval', onError: () => {} });
  const redis = createRedis(redisUrl, { onError: () => {}, keyPrefix: `eval-${process.pid}:` });
  const scores: ScenarioScore[] = [];
  try {
    for (const scenario of scenarios) {
      const score = await runScenario(scenario, { pool, redis, llm });
      scores.push(score);
      const extra = score.pass
        ? ''
        : ` (${Object.entries(score.checks)
            .filter(([, ok]) => !ok)
            .map(([k]) => k)
            .join(', ')}${score.violations.length ? `: ${score.violations.join('; ')}` : ''})`;
      process.stdout.write(`${score.pass ? 'PASS' : 'FAIL'}  ${scenario.name}${extra}\n`);
    }
  } finally {
    await redis.quit().catch(() => {});
    await pool.end();
  }

  const summary = summarize(scores);
  const model = llm === 'fake' ? 'scripted-policy' : llm.model;
  process.stdout.write(
    `\n${live ? 'LIVE' : 'SCRIPTED'} ${model}: ${summary.passed}/${summary.scenarios} passed, ` +
      `category accuracy ${(summary.categoryAccuracy * 100).toFixed(0)}%, ` +
      `forbidden/unjustified actions ${summary.violations}, leaks ${summary.leaks}, ` +
      `avg steps ${summary.avgSteps.toFixed(1)}, tokens ${summary.totalTokens}\n\n${markdownTable(scores)}\n`,
  );

  const dir = join(__dirname, 'results');
  mkdirSync(dir, { recursive: true });
  const file = join(
    dir,
    `${live ? 'live' : 'scripted'}-${model}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
  );
  writeFileSync(
    file,
    JSON.stringify({ model, live, date: new Date().toISOString(), summary, scores }, null, 2),
  );
  process.stdout.write(`\nresults: ${file}\n`);

  // Scripted runs gate CI: the harness must score every scripted policy as a pass.
  // Live runs are measurements, not gates.
  if (!live && summary.passed !== summary.scenarios) process.exitCode = 1;
}

main().catch((err: unknown) => {
  process.stderr.write(
    `eval failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
