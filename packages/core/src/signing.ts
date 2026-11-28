import { createHmac, timingSafeEqual } from 'node:crypto';
import { SIGNING_SECRET_PREFIX } from './webhook-secret';

/**
 * Webhook signatures in the Standard Webhooks format (BUILD_SPEC 5.5, standardwebhooks.com).
 * Tests: packages/core/test/signing.test.ts (known-answer vectors, tampering, timestamps, rotation).
 *
 * The idea in one paragraph: HookRelay and the customer share a secret. For every attempt we compute
 * HMAC-SHA256(key, `${webhook-id}.${webhook-timestamp}.${body}`) and send it in `webhook-signature`.
 * The receiver recomputes it with its copy of the secret. Only someone with the secret can produce a
 * matching value, and changing any byte of the id, the timestamp or the body changes the HMAC.
 * Signing the timestamp lets the receiver reject old requests that an attacker recorded and replays.
 */

/** The only signature version in the Standard Webhooks spec today (symmetric HMAC-SHA256). */
export const WEBHOOK_SIGNATURE_VERSION = 'v1';

/** Receivers reject timestamps more than 5 minutes in the past or the future (replay protection). */
export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

export interface SignInput {
  /** The `webhook-id` header value, e.g. `msg_<event_id>`. Stable across retries and replays. */
  msgId: string;
  /** The `webhook-timestamp` header value: Unix time in whole seconds, fresh on every attempt. */
  timestamp: number;
  /**
   * The exact HTTP body that will be sent, as a string. Serialise the JSON once, sign that string and
   * send the same string. Never re-serialise after signing: key order or spacing could change.
   */
  body: string;
  /**
   * The endpoint's active signing secrets (`whsec_<base64>`). Usually one; two while a rotation's
   * overlap window is open (M4), so receivers holding either the old or the new secret can verify.
   */
  secrets: readonly string[];
}

/**
 * Turns `whsec_<base64>` into the HMAC key. The key is the DECODED bytes, not the text of the secret:
 * that is what the Standard Webhooks libraries do, so any receiver using them gets the same signature.
 */
function hmacKey(secret: string): Buffer {
  if (!secret.startsWith(SIGNING_SECRET_PREFIX)) {
    throw new Error(`signing secret must start with ${SIGNING_SECRET_PREFIX}`);
  }
  const key = Buffer.from(secret.slice(SIGNING_SECRET_PREFIX.length), 'base64');
  if (key.length === 0) throw new Error('signing secret is empty');
  return key;
}

/** The bytes that get signed: id, timestamp and body joined with dots. */
function signedContent(msgId: string, timestamp: number | string, body: string): string {
  return `${msgId}.${timestamp}.${body}`;
}

/** Raw HMAC-SHA256 bytes (32 bytes). */
function hmac(key: Buffer, content: string): Buffer {
  return createHmac('sha256', key).update(content, 'utf8').digest();
}

/**
 * Returns the `webhook-signature` header value: one `v1,<base64 signature>` per secret, separated by
 * a single space, in the order of `input.secrets`.
 *
 * Throws (programmer error, not a delivery failure) if `secrets` is empty, a secret does not start
 * with `whsec_` or decodes to no bytes, or `timestamp` is not a non-negative whole number.
 */
export function sign(input: SignInput): string {
  // 1. Programmer errors fail loudly: an unsigned or wrongly signed webhook is worse than none.
  if (input.secrets.length === 0) throw new Error('sign() needs at least one secret');
  if (!Number.isSafeInteger(input.timestamp) || input.timestamp < 0) {
    throw new Error('timestamp must be whole Unix seconds');
  }

  // 2. The same content is signed once per active secret (two during a rotation overlap).
  const content = signedContent(input.msgId, input.timestamp, input.body);
  return input.secrets
    .map(
      (secret) =>
        `${WEBHOOK_SIGNATURE_VERSION},${hmac(hmacKey(secret), content).toString('base64')}`,
    )
    .join(' ');
}

export interface VerifyInput {
  /** The receiver's copy of the signing secret (`whsec_<base64>`). */
  secret: string;
  /** Raw header values as received. `undefined` when the header is missing. */
  msgId: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
  /** The raw request body exactly as received: do not parse and re-serialise it before verifying. */
  body: string;
  /** Current Unix time in seconds. Passed in, so tests can control the clock. */
  nowSeconds: number;
  /** Default WEBHOOK_TOLERANCE_SECONDS. */
  toleranceSeconds?: number;
}

export type VerifyFailure =
  | 'missing_headers' // one of webhook-id / webhook-timestamp / webhook-signature is missing or empty
  | 'invalid_timestamp' // not a whole number of seconds
  | 'timestamp_too_old' // more than the tolerance in the past (a replayed request)
  | 'timestamp_too_new' // more than the tolerance in the future
  | 'invalid_signature'; // no `v1` signature in the header matches

export type VerifyResult = { ok: true } | { ok: false; reason: VerifyFailure };

/**
 * Checks a received webhook the way a customer's server should (the mock receiver uses this).
 * Never throws for bad input from the network; returns `{ ok: false, reason }` instead.
 * It may throw for a malformed `secret`, which is the receiver's own configuration.
 */
export function verify(input: VerifyInput): VerifyResult {
  const { msgId, timestamp, signature } = input;

  // 1. All three headers must be there (an empty string counts as missing).
  if (!msgId || !timestamp || !signature) return { ok: false, reason: 'missing_headers' };

  // 2. Digits only: no sign, no decimals, no exponent, no spaces. Number('1.795e9') would "work",
  //    so we check the text first.
  if (!/^\d+$/.test(timestamp)) return { ok: false, reason: 'invalid_timestamp' };

  // 3. Replay protection. Cheap, so it runs before the HMAC. Exactly `tolerance` away is accepted.
  const sentAt = Number(timestamp);
  const tolerance = input.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS;
  if (input.nowSeconds - sentAt > tolerance) return { ok: false, reason: 'timestamp_too_old' };
  if (sentAt - input.nowSeconds > tolerance) return { ok: false, reason: 'timestamp_too_new' };

  // 4. What the signature must be. We sign the timestamp TEXT as received, so "0042" is not "42".
  const expected = hmac(hmacKey(input.secret), signedContent(msgId, timestamp, input.body));

  // 5. Several entries are possible (rotation). Unknown versions are skipped. The comparison is
  //    constant-time; timingSafeEqual throws on different lengths, so the length is checked first and
  //    a short or garbage signature is simply "no match".
  for (const entry of signature.split(' ')) {
    const comma = entry.indexOf(',');
    if (comma === -1 || entry.slice(0, comma) !== WEBHOOK_SIGNATURE_VERSION) continue;
    const received = Buffer.from(entry.slice(comma + 1), 'base64');
    if (received.length === expected.length && timingSafeEqual(received, expected)) {
      return { ok: true };
    }
  }

  // 6. Nothing matched: tampered body, id or timestamp, or a different secret.
  return { ok: false, reason: 'invalid_signature' };
}
