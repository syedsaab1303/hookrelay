import { Pool, type PoolClient, type QueryResultRow } from 'pg';

export type { Pool, PoolClient };

export interface PoolOptions {
  /** Shows up in `pg_stat_activity`, which helps when debugging connections. */
  applicationName: string;
  max?: number;
  /** Called when an idle pooled connection fails (for example the database restarted). */
  onError: (err: Error) => void;
}

/** Creates the PostgreSQL connection pool. One pool per process. */
export function createPool(connectionString: string, options: PoolOptions): Pool {
  const pool = new Pool({
    connectionString,
    application_name: options.applicationName,
    max: options.max ?? 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
  // Without this listener an error on an idle client is an unhandled 'error' event and crashes the process.
  pool.on('error', options.onError);
  return pool;
}

/**
 * Thin query helper: runs parameterised SQL and returns typed rows.
 * Values always travel as `params` ($1, $2, ...), never concatenated into `sql`, which prevents SQL injection.
 */
export async function query<Row extends QueryResultRow>(
  db: Pool | PoolClient,
  sql: string,
  params: readonly unknown[] = [],
): Promise<Row[]> {
  const result = await db.query<Row>(sql, [...params]);
  return result.rows;
}
