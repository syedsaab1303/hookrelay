import { describe, expect, it } from '@jest/globals';
import { z } from 'zod';
import { HttpError } from '../src/errors';
import { serializerCompiler, validatorCompiler } from '../src/zod';

const route = { method: 'POST', url: '/v1/things' };

describe('validatorCompiler', () => {
  const validate = validatorCompiler({
    ...route,
    httpPart: 'body',
    schema: z.object({ name: z.string().min(1), count: z.coerce.number().int() }),
  });

  it('returns the parsed (coerced) value for valid input', () => {
    expect(validate({ name: 'a', count: '3' })).toEqual({ value: { name: 'a', count: 3 } });
  });

  it('returns a 400 validation_error that names the failing fields', () => {
    const result = validate({ name: '' }) as { error: HttpError };
    expect(result.error).toBeInstanceOf(HttpError);
    expect(result.error.statusCode).toBe(400);
    expect(result.error.code).toBe('validation_error');
    expect(result.error.message).toContain('body.name');
    expect(result.error.message).toContain('body.count');
  });

  it('refuses a route schema that is not zod', () => {
    expect(() => validatorCompiler({ ...route, schema: { type: 'object' } })).toThrow(/zod/);
  });
});

describe('serializerCompiler', () => {
  const serialize = serializerCompiler({
    ...route,
    schema: z.object({ id: z.string(), created_at: z.date().transform((d) => d.toISOString()) }),
  });

  it('drops fields the response schema does not declare (nothing extra can leak)', () => {
    const json = serialize({
      id: 'k1',
      created_at: new Date('2026-11-27T10:00:00.000Z'),
      key_hash: 'secret-bytes',
    });
    expect(JSON.parse(json)).toEqual({ id: 'k1', created_at: '2026-11-27T10:00:00.000Z' });
  });

  it('throws (so the request fails with 500) if a handler returns the wrong shape', () => {
    expect(() => serialize({ id: 1 })).toThrow();
  });
});
