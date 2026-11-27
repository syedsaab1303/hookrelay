import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import { query, withTransaction } from './db';

declare const tenantIdBrand: unique symbol;

/**
 * A tenant id that came from a trusted source. The brand makes the compiler reject a plain string,
 * so an id taken from a request body (or from LLM output) cannot be passed where a TenantId is expected.
 */
export type TenantId = string & { readonly [tenantIdBrand]: true };

/**
 * The only way to make a TenantId. Call it only for ids from an authenticated API key,
 * or for a tenant row the code itself just created (seed script, tests).
 */
export function asTenantId(id: string): TenantId {
  return id as TenantId;
}

/**
 * Seatbelt for tenant isolation: a tenant-scoped query must mention `tenant_id` and use `$1`
 * (which TenantScope always binds to the tenant). It catches the "forgot the filter" mistake;
 * the isolation integration tests are the actual proof.
 */
export function assertTenantScoped(sql: string): void {
  if (!/\btenant_id\b/.test(sql) || !/\$1(?!\d)/.test(sql)) {
    throw new Error('Tenant-scoped SQL must filter on tenant_id using $1 (TenantScope binds $1).');
  }
}

/**
 * Everything a request does with tenant data goes through a TenantScope.
 * `$1` is always the tenant id from the API key; callers' parameters start at `$2`.
 *
 *   scope.query('SELECT * FROM endpoints WHERE tenant_id = $1 AND id = $2', [endpointId])
 *
 * An id belonging to another tenant simply matches no rows, which the API turns into 404.
 */
export class TenantScope {
  constructor(
    readonly tenantId: TenantId,
    private readonly db: Pool | PoolClient,
  ) {}

  async query<Row extends QueryResultRow>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<Row[]> {
    assertTenantScoped(sql);
    return query<Row>(this.db, sql, [this.tenantId, ...params]);
  }

  /** Runs `fn` in one transaction. The scope given to `fn` uses the transaction's connection. */
  async transaction<T>(fn: (tx: TenantScope) => Promise<T>): Promise<T> {
    if (!(this.db instanceof Pool)) {
      throw new Error('Nested transactions are not supported: already inside a transaction.');
    }
    return withTransaction(this.db, (client) => fn(new TenantScope(this.tenantId, client)));
  }
}
