import { describe, expect, it } from '@jest/globals';
import { parseDeliveryMessage } from '../src/messages';

const valid = {
  delivery_id: '6a1c4a64-8a0b-4d5e-b5b3-5b9f0c4f2e11',
  tenant_id: '0b6f2d0e-5d43-4c1e-9a55-3f1f6c2b7a10',
  endpoint_id: '9d2b1c3a-1e4f-4a5b-8c7d-6e5f4a3b2c1d',
  round: 1,
  reason: 'initial',
};

const raw = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8');

describe('parseDeliveryMessage', () => {
  it('accepts a valid pointer message', () => {
    expect(parseDeliveryMessage(raw(valid))).toEqual({ ok: true, message: valid });
  });

  it.each([
    ['null', null, 'empty_message'],
    ['an empty value', Buffer.alloc(0), 'empty_message'],
    ['broken JSON', Buffer.from('{"delivery_id":', 'utf8'), 'invalid_json'],
  ])('reports %s without throwing', (_what, value, error) => {
    expect(parseDeliveryMessage(value)).toEqual({ ok: false, error });
  });

  it.each([
    ['a bad uuid', { ...valid, delivery_id: 'nope' }, 'delivery_id'],
    ['round 0', { ...valid, round: 0 }, 'round'],
    ['an unknown reason', { ...valid, reason: 'because' }, 'reason'],
    ['a missing field', { ...valid, tenant_id: undefined }, 'tenant_id'],
  ])('reports a schema error for %s, naming the field', (_what, value, field) => {
    const result = parseDeliveryMessage(raw(value));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(new RegExp(`^invalid_schema: ${field}: `));
  });
});
