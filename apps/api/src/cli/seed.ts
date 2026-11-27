import { baseConfigSchema, createPool, loadConfig, ROLES, TenantScope } from '@hookrelay/core';
import { createApiKey } from '../services/api-keys';
import { SYSTEM_ACTOR } from '../services/audit';
import { createTenant } from '../services/tenants';

/**
 * `pnpm seed`: creates a fresh demo tenant with one API key per role and prints the keys once.
 * There are no user accounts (non-goal), so this is how the first keys come to exist.
 * Each run creates a new tenant, which is also handy for trying tenant isolation by hand.
 * (Part 1.2 adds two demo endpoints pointing at the mock receiver.)
 */
async function main(): Promise<void> {
  const config = loadConfig(baseConfigSchema.pick({ DATABASE_URL: true }));
  const pool = createPool(config.DATABASE_URL, {
    applicationName: 'hookrelay-seed',
    onError: () => {},
  });

  try {
    const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const tenant = await createTenant(pool, `Demo tenant ${stamp}`);
    const scope = new TenantScope(tenant.id, pool);

    const keys: { role: string; key: string }[] = [];
    for (const role of ROLES) {
      const created = await createApiKey(scope, SYSTEM_ACTOR, { name: `demo-${role}`, role });
      keys.push({ role, key: created.key });
    }

    // Printed on purpose: this is the only time these keys are visible. They are not logged.
    const lines = [
      '',
      `Tenant: ${tenant.name} (${tenant.id})`,
      '',
      'API keys (shown once, store them now):',
      ...keys.map(({ role, key }) => `  ${role.padEnd(9)} ${key}`),
      '',
      'Try:  curl -H "Authorization: Bearer <admin key>" http://127.0.0.1:3000/v1/me',
      '',
    ];
    process.stdout.write(lines.join('\n'));
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`seed failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
