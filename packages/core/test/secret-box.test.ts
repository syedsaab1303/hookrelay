import { randomBytes } from 'node:crypto';
import { describe, expect, it } from '@jest/globals';
import { decryptSecret, encryptSecret, endpointSecretContext } from '../src/secret-box';
import { generateSigningSecret } from '../src/webhook-secret';

const key = randomBytes(32);
const context = endpointSecretContext('11111111-1111-4111-8111-111111111111');
const secret = 'whsec_dGVzdC1zZWNyZXQtdmFsdWUtMzItYnl0ZXMtbG9uZyE=';

/** Returns a copy of `buf` with one bit flipped at `index`. */
function flip(buf: Buffer, index: number): Buffer {
  const copy = Buffer.from(buf);
  copy[index] = (copy[index] ?? 0) ^ 0x01;
  return copy;
}

describe('encryptSecret / decryptSecret (AES-256-GCM)', () => {
  it('round-trips', () => {
    expect(decryptSecret(encryptSecret(secret, key, context), key, context)).toBe(secret);
  });

  it('stores iv (12) | tag (16) | ciphertext, and never the plaintext', () => {
    const stored = encryptSecret(secret, key, context);
    expect(stored.length).toBe(12 + 16 + Buffer.byteLength(secret));
    expect(stored.toString('utf8')).not.toContain('whsec_');
  });

  it('uses a fresh IV, so the same secret encrypts differently every time', () => {
    const a = encryptSecret(secret, key, context);
    const b = encryptSecret(secret, key, context);
    expect(a.equals(b)).toBe(false);
    expect(a.subarray(0, 12).equals(b.subarray(0, 12))).toBe(false);
  });

  it.each([
    ['IV', 0],
    ['auth tag', 12],
    ['ciphertext', 30],
  ])('rejects a tampered %s', (_part, index) => {
    const stored = encryptSecret(secret, key, context);
    expect(() => decryptSecret(flip(stored, index), key, context)).toThrow();
  });

  it('rejects the wrong key', () => {
    const stored = encryptSecret(secret, key, context);
    expect(() => decryptSecret(stored, randomBytes(32), context)).toThrow();
  });

  it("rejects another endpoint's context (ciphertext copied to another row)", () => {
    const stored = encryptSecret(secret, key, context);
    const other = endpointSecretContext('22222222-2222-4222-8222-222222222222');
    expect(() => decryptSecret(stored, key, other)).toThrow();
  });

  it('requires a 32-byte key', () => {
    expect(() => encryptSecret(secret, randomBytes(16), context)).toThrow(/32 bytes/);
  });
});

describe('generateSigningSecret', () => {
  it('is whsec_ + base64 of 32 random bytes (Standard Webhooks format)', () => {
    const value = generateSigningSecret();
    expect(value).toMatch(/^whsec_[A-Za-z0-9+/]+={0,2}$/);
    expect(Buffer.from(value.slice('whsec_'.length), 'base64')).toHaveLength(32);
    expect(generateSigningSecret()).not.toBe(value);
  });
});
