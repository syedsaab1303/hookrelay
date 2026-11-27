import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * API key format: `hr_live_` + 32 random bytes in base64url (43 characters).
 *
 * - The full key is shown to the caller exactly once, when it is created.
 * - We store only its SHA-256 hash. A database leak does not reveal usable keys.
 * - SHA-256 (fast) rather than bcrypt (slow) is correct here: bcrypt protects low-entropy
 *   passwords from guessing, but a 256-bit random key cannot be guessed, so a slow hash would only
 *   add latency to every request. A fast, deterministic hash also lets us look the key up by index.
 */
export const API_KEY_PREFIX = 'hr_live_';
const RANDOM_BYTES = 32;
/** How many characters of the random part are kept in the display prefix (e.g. hr_live_ab12cd34). */
const DISPLAY_CHARS = 8;
const KEY_PATTERN = /^hr_live_[A-Za-z0-9_-]{43}$/;

export interface GeneratedApiKey {
  /** The secret. Return it to the caller once; never store or log it. */
  key: string;
  /** Safe to store and show in the UI, e.g. `hr_live_ab12cd34`. */
  prefix: string;
  /** SHA-256 of the full key. This is what the database stores. */
  hash: Buffer;
}

export function generateApiKey(): GeneratedApiKey {
  const key = API_KEY_PREFIX + randomBytes(RANDOM_BYTES).toString('base64url');
  return {
    key,
    prefix: key.slice(0, API_KEY_PREFIX.length + DISPLAY_CHARS),
    hash: hashApiKey(key),
  };
}

export function hashApiKey(key: string): Buffer {
  return createHash('sha256').update(key, 'utf8').digest();
}

/** Cheap format check before touching the database. */
export function isWellFormedApiKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

/** Extracts the token from an `Authorization: Bearer <token>` header. Returns null if absent or malformed. */
export function parseBearerToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = /^Bearer[ ]+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/** Constant-time comparison: the time taken does not depend on where the first differing byte is. */
export function hashesEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}
