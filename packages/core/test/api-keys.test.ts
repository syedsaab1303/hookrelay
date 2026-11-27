import { createHash } from 'node:crypto';
import { describe, expect, it } from '@jest/globals';
import {
  API_KEY_PREFIX,
  generateApiKey,
  hashApiKey,
  hashesEqual,
  isWellFormedApiKey,
  parseBearerToken,
} from '../src/api-keys';

describe('generateApiKey', () => {
  it('produces hr_live_ + 43 base64url characters (256 random bits)', () => {
    const { key } = generateApiKey();
    expect(key.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(key).toMatch(/^hr_live_[A-Za-z0-9_-]{43}$/);
    expect(isWellFormedApiKey(key)).toBe(true);
  });

  it('keeps a short display prefix and the SHA-256 of the full key', () => {
    const { key, prefix, hash } = generateApiKey();
    expect(prefix).toBe(key.slice(0, 16));
    expect(prefix).toHaveLength('hr_live_'.length + 8);
    expect(hash.equals(createHash('sha256').update(key).digest())).toBe(true);
  });

  it('never repeats', () => {
    const keys = new Set(Array.from({ length: 1000 }, () => generateApiKey().key));
    expect(keys.size).toBe(1000);
  });
});

describe('parseBearerToken', () => {
  it.each([
    ['Bearer abc', 'abc'],
    ['bearer abc', 'abc'],
    ['  Bearer   abc  ', 'abc'],
  ])('accepts %p', (header, token) => {
    expect(parseBearerToken(header)).toBe(token);
  });

  it.each([[undefined], [''], ['abc'], ['Basic abc'], ['Bearer'], ['Bearer a b']])(
    'rejects %p',
    (header) => {
      expect(parseBearerToken(header)).toBeNull();
    },
  );
});

describe('isWellFormedApiKey', () => {
  it.each([
    'hr_live_short',
    'sk_live_' + 'a'.repeat(43),
    'hr_live_' + 'a'.repeat(44),
    'hr_live_' + '!'.repeat(43),
  ])('rejects %p', (key) => {
    expect(isWellFormedApiKey(key)).toBe(false);
  });
});

describe('hashesEqual', () => {
  it('compares hashes, including different lengths', () => {
    const a = hashApiKey('x');
    expect(hashesEqual(a, hashApiKey('x'))).toBe(true);
    expect(hashesEqual(a, hashApiKey('y'))).toBe(false);
    expect(hashesEqual(a, a.subarray(0, 10))).toBe(false);
  });
});
