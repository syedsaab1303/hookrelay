import { createPool, loadConfig, ROLES, TenantScope } from '@hookrelay/core';
import { z } from 'zod';
import { apiConfigSchema } from '../config';
import { createApiKey } from '../services/api-keys';
import { SYSTEM_ACTOR } from '../services/audit';
import { createEndpoint } from '../services/endpoints';
import { createTenant } from '../services/tenants';

const seedConfigSchema = apiConfigSchema
  .pick({ DATABASE_URL: true, SECRET_ENC_KEY: true, SSRF_DEV_ALLOW_HOSTS: true })
  .extend({
    /** Where the demo endpoints point. The mock receiver listens on port 4000 in development. */
    SEED_RECEIVER_URL: z.url().default('http://127.0.0.1:4000'),
  });

/**
 * `pnpm seed`: creates a fresh demo tenant with one API key per role and two endpoints that point
 * at the mock receiver, and prints the keys and signing secrets once. If the mock receiver is running,
 * it also gives each hook its signing secret (like a customer pasting it into their server's config),
 * so the receiver can verify signatures right away.
 * There are no user accounts (non-goal), so this is how the first keys come to exist.
 * Each run creates a new tenant, which is also handy for trying tenant isolation by hand.
 */
async function main(): Promise<void> {
  const config = loadConfig(seedConfigSchema);
  const pool = createPool(config.DATABASE_URL, {
    applicationName: 'hookrelay-seed',
    onError: () => {},
  });

  try {
    const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const tenant = await createTenant(pool, `Demo tenant ${stamp}`);
    const scope = new TenantScope(tenant.id, pool);

    const keys: string[] = [];
    for (const role of ROLES) {
      const created = await createApiKey(scope, SYSTEM_ACTOR, { name: `demo-${role}`, role });
      keys.push(`  ${role.padEnd(9)} ${created.key}`);
    }

    const security = {
      secretKey: config.SECRET_ENC_KEY,
      devAllowHosts: config.SSRF_DEV_ALLOW_HOSTS,
    };
    const base = config.SEED_RECEIVER_URL.replace(/\/$/, '');
    const demoEndpoints = [
      { name: 'alpha', event_types: ['*'] },
      { name: 'beta', event_types: ['order.created', 'order.paid'] },
    ];
    const endpoints: string[] = [];
    for (const demo of demoEndpoints) {
      const created = await createEndpoint(
        scope,
        SYSTEM_ACTOR,
        {
          url: `${base}/hook/${demo.name}`,
          description: `Demo endpoint ${demo.name} (mock receiver)`,
          event_types: demo.event_types,
          rate_limit_per_sec: 10,
          rate_limit_burst: 20,
          timeout_ms: 10_000,
        },
        security,
      );
      const registered = await giveSecretToReceiver(base, demo.name, created.signing_secret);
      endpoints.push(
        `  ${demo.name.padEnd(6)} ${created.url}  [${created.event_types.join(', ')}]`,
        `         id ${created.id}`,
        `         signing secret ${created.signing_secret}`,
        registered
          ? '         (given to the mock receiver: it verifies signatures for this hook)'
          : `         (mock receiver not reachable: paste the secret on its control page, ${base}/)`,
      );
    }

    // Printed on purpose: this is the only time these values are visible. They are not logged.
    const lines = [
      '',
      `Tenant: ${tenant.name} (${tenant.id})`,
      '',
      'API keys (shown once, store them now):',
      ...keys,
      '',
      'Endpoints (signing secrets shown once):',
      ...endpoints,
      '',
      'Try:  curl.exe -H "Authorization: Bearer <paste the viewer key>" http://127.0.0.1:3000/v1/endpoints',
      '',
    ];
    process.stdout.write(lines.join('\n'));
  } finally {
    await pool.end();
  }
}

/** Best effort: tells the mock receiver (if it runs at `base`) the secret of hook `name`. */
async function giveSecretToReceiver(base: string, name: string, secret: string): Promise<boolean> {
  try {
    const res = await fetch(`${base}/control/hooks/${name}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret }),
      signal: AbortSignal.timeout(1_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`seed failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
