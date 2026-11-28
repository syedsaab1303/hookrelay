// `pnpm init:env`: creates .env from .env.example, or adds variables that are missing from an
// existing .env (your current values are never changed). Empty secrets such as SECRET_ENC_KEY are
// filled with fresh random values, so no real secret ever needs to be committed.
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const examplePath = join(root, '.env.example');
const envPath = join(root, '.env');

/** Variables that get a generated value when they are empty. */
const GENERATED = {
  SECRET_ENC_KEY: () => randomBytes(32).toString('base64'),
};

const example = readFileSync(examplePath, 'utf8');

if (!existsSync(envPath)) {
  const filled = example.replace(/^([A-Z0-9_]+)=$/gm, (line, key) =>
    key in GENERATED ? `${key}=${GENERATED[key]()}` : line,
  );
  writeFileSync(envPath, filled);
  console.log('Created .env from .env.example (generated: SECRET_ENC_KEY).');
  process.exit(0);
}

const current = parseEnv(readFileSync(envPath, 'utf8'));
const wanted = parseEnv(example);
const added = [];
for (const [key, exampleValue] of Object.entries(wanted)) {
  if (current[key] !== undefined && current[key] !== '') continue;
  if (current[key] === '' && !(key in GENERATED)) continue;
  const value = key in GENERATED && exampleValue === '' ? GENERATED[key]() : exampleValue;
  if (current[key] === '') {
    // Present but empty: fill it in place.
    const text = readFileSync(envPath, 'utf8').replace(
      new RegExp(`^${key}=$`, 'm'),
      `${key}=${value}`,
    );
    writeFileSync(envPath, text);
  } else {
    appendFileSync(envPath, `\n${key}=${value}`);
  }
  added.push(key);
}
console.log(
  added.length === 0
    ? '.env already has every variable from .env.example. Nothing changed.'
    : `Added to .env: ${added.join(', ')} (existing values untouched).`,
);
