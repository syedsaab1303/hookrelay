// Runs the plain-SQL migrations in infra/migrations with node-pg-migrate.
//
//   pnpm migrate         apply all pending migrations
//   pnpm migrate:down    roll back the most recent migration
//
// DATABASE_URL comes from the environment, or from .env when running locally.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = join(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const direction = process.argv[2] === 'down' ? 'down' : 'up';
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env or export it.');
  process.exit(1);
}

try {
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
