import { describe, expect, it } from '@jest/globals';
import { canonicalJson, requestHash } from '../src/canonical-json';

describe('canonicalJson', () => {
  it('sorts keys at every depth and drops whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}',
    );
  });

  it('keeps array order (order inside arrays has meaning)', () => {
    expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]));
  });

  it('handles primitives and escaping', () => {
    expect(canonicalJson('a"b')).toBe('"a\\"b"');
    expect(canonicalJson(1.5)).toBe('1.5');
    expect(canonicalJson(true)).toBe('true');
  });
});

describe('requestHash', () => {
  it('is equal for the same meaning, different key order', () => {
    const a = requestHash({ type: 'order.created', payload: { id: 1, total: 99 } });
    const b = requestHash({ payload: { total: 99, id: 1 }, type: 'order.created' });
    expect(a.equals(b)).toBe(true);
  });

  it('differs when any value differs', () => {
    const a = requestHash({ type: 'order.created', payload: { id: 1 } });
    const b = requestHash({ type: 'order.created', payload: { id: 2 } });
    expect(a.equals(b)).toBe(false);
  });
});
