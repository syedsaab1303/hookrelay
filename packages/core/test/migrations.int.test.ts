import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { createPool, query, type Pool } from '../src/db';

/**
 * Integration: needs PostgreSQL from `docker compose up -d --wait`.
 * `pnpm test:integration` applies migrations before Jest starts.
 */
describe('initial migration', () => {
  let pool: Pool;

  beforeAll(() => {
    const url = process.env['DATABASE_URL'];
    if (!url) throw new Error('DATABASE_URL must be set for integration tests');
    pool = createPool(url, { applicationName: 'hookrelay-test', onError: () => {} });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('creates every table from the spec', async () => {
    const rows = await query<{ table_name: string }>(
      pool,
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    const tables = rows.map((row) => row.table_name);

    expect(tables).toEqual(
      expect.arrayContaining([
        'tenants',
        'api_keys',
        'endpoints',
        'endpoint_secrets',
        'events',
        'deliveries',
        'delivery_attempts',
        'outbox',
        'audit_log',
        'agent_runs',
        'agent_steps',
        'agent_actions',
      ]),
    );
  });

  it('creates the api_role enum with the four roles', async () => {
    const rows = await query<{ role: string }>(
      pool,
      `SELECT unnest(enum_range(NULL::api_role))::text AS role`,
    );
    expect(rows.map((row) => row.role)).toEqual(['admin', 'operator', 'viewer', 'ingest']);
  });

  it('enforces the delivery status CHECK constraint', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const [tenant] = await query<{ id: string }>(
        client,
        `INSERT INTO tenants (name) VALUES ('t') RETURNING id`,
      );
      const [endpoint] = await query<{ id: string }>(
        client,
        `INSERT INTO endpoints (tenant_id, url) VALUES ($1, 'https://example.com') RETURNING id`,
        [tenant?.id],
      );
      const [event] = await query<{ id: string }>(
        client,
        `INSERT INTO events (tenant_id, type, payload) VALUES ($1, 'x', '{}') RETURNING id`,
        [tenant?.id],
      );

      await expect(
        client.query(
          `INSERT INTO deliveries (tenant_id, event_id, endpoint_id, status) VALUES ($1, $2, $3, 'bogus')`,
          [tenant?.id, event?.id, endpoint?.id],
        ),
      ).rejects.toThrow(/deliveries_status_check/);
    } finally {
      // Nothing from this test is kept.
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
