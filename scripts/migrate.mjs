// Runs the plain-SQL migrations in infra/migrations with node-pg-migrate.
//
//   pnpm migrate         apply all pending migrations to DATABASE_URL
//   pnpm migrate:down    roll back the most recent migration
//   node scripts/migrate.mjs up --test
//                        same, for TEST_DATABASE_URL (falls back to DATABASE_URL, e.g. in CI),
//                        creating that database first if it does not exist
//
// Connection strings come from the environment, or from .env when running locally.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { runner } from 'node-pg-migrate';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = join(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const direction = process.argv[2] === 'down' ? 'down' : 'up';
const forTests = process.argv.includes('--test');
// `||`, not `??`: an empty TEST_DATABASE_URL means "not set".
const databaseUrl = forTests
  ? process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  : process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is not set. Run `pnpm init:env` or export it.');
  process.exit(1);
}

/** Creates the target database if it is missing (connecting to the server's `postgres` database). */
async function ensureDatabase(url) {
  const target = new URL(url);
  const name = decodeURIComponent(target.pathname.slice(1));
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`unexpected database name: ${name}`);
  const adminUrl = new URL(url);
  adminUrl.pathname = '/postgres';
  const client = new pg.Client({ connectionString: adminUrl.href });
  await client.connect();
  try {
    const found = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (found.rowCount === 0) {
      await client.query(`CREATE DATABASE "${name}"`);
      console.log(`Created database ${name}.`);
    }
  } finally {
    await client.end();
  }
}

try {
  if (forTests) await ensureDatabase(databaseUrl);
  const applied = await runner({
    databaseUrl,
    dir: join(root, 'infra', 'migrations'),
    migrationsTable: 'pgmigrations',
    direction,
    count: direction === 'down' ? 1 : Infinity,
    // All pending migrations run in one transaction: either all apply or none do.
    singleTransaction: true,
    // Fail if the order on disk does not match the order already applied.
    checkOrder: true,
    log: (message) => console.log(message),
  });
  console.log(
    applied.length === 0
      ? 'No migrations to run.'
      : `Migrated ${direction}: ${applied.map((m) => m.name).join(', ')}`,
  );
} catch (err) {
  console.error(`Migration failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
