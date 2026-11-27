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
 * Runs `fn` inside one transaction on one connection: BEGIN, then COMMIT if `fn` resolves,
 * ROLLBACK if it throws. Either every statement in `fn` is saved, or none is.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  // If ROLLBACK itself fails the connection is in an unknown state: release(err) discards it.
  let brokenConnection: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      brokenConnection =
        rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    }
    throw err;
  } finally {
    client.release(brokenConnection);
  }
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
