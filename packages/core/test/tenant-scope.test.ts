import { describe, expect, it } from '@jest/globals';
import { assertTenantScoped } from '../src/tenant-scope';

describe('assertTenantScoped', () => {
  it.each([
    'SELECT * FROM endpoints WHERE tenant_id = $1 AND id = $2',
    'INSERT INTO api_keys (tenant_id, name) VALUES ($1, $2)',
    'UPDATE deliveries SET status = $2 WHERE tenant_id = $1',
  ])('accepts %p', (sql) => {
    expect(() => assertTenantScoped(sql)).not.toThrow();
  });

  it.each([
    ['no tenant filter at all', 'SELECT * FROM endpoints WHERE id = $1'],
    ['tenant_id but no $1', 'SELECT * FROM endpoints WHERE tenant_id = $2'],
    ['$10 is not $1', 'SELECT * FROM endpoints WHERE tenant_id = $10'],
    ['similar column name', 'SELECT * FROM endpoints WHERE my_tenant_id_x = $1'],
  ])('rejects SQL with %s', (_label, sql) => {
    expect(() => assertTenantScoped(sql)).toThrow(/tenant_id/);
  });
});
