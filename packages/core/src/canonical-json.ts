import { createHash } from 'node:crypto';

/**
 * JSON with object keys sorted, recursively, and no whitespace. Two bodies that mean the same thing
 * (`{"a":1,"b":2}` and `{ "b": 2, "a": 1 }`) produce the same string.
 *
 * Used for the idempotency check: a client retrying the same request must not get a 422 just because
 * its JSON library ordered keys differently. Input is parsed JSON, so it never contains `undefined`.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${fields.join(',')}}`;
}

/** SHA-256 of the canonical JSON form. Stored as `events.request_hash`. */
export function requestHash(value: unknown): Buffer {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest();
}
