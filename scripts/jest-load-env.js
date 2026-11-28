// Integration tests read connection strings from the environment.
// Locally they come from .env; in CI they are set by the workflow (and no .env exists).
//
// Jest gives every test file its own copy of process.env, so process.loadEnvFile() (which writes to
// the real process environment) would not reach the test. We parse the file and assign into the
// test's process.env instead. Variables that are already set win, like with loadEnvFile.
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseEnv } = require('node:util');

const envFile = join(__dirname, '..', '.env');
if (existsSync(envFile)) {
  const values = parseEnv(readFileSync(envFile, 'utf8'));
  for (const [key, value] of Object.entries(values)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

// Tests use their own database when one is configured, never the dev database.
if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
}
