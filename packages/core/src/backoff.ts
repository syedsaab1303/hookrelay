/**
 * Retry delays: exponential backoff with EQUAL jitter (BUILD_SPEC 5.4).
 *
 *   exp   = min(cap, base * 2^(n-1))        n = retry number within the round, 1-based
 *   delay = exp/2 + random(0, exp/2)
 *
 * Why exponential: a receiver that is down needs time; hammering it every second helps nobody.
 * Why jitter: if 10 000 deliveries failed at the same moment (the receiver went down), plain backoff
 * would retry all of them at the same moments again (a "thundering herd"). Random spread avoids that.
 * Why EQUAL jitter (not full jitter, random(0, exp)): it keeps at least half of the backoff, so a retry
 * never comes back almost immediately, while still spreading the herd over exp/2.
 */

export interface RetryPolicy {
  baseMs: number;
  capMs: number;
  /** Attempts per round (a replay starts a new round). After the last one the delivery is `dead`. */
  maxAttempts: number;
}

/** Production defaults: 5 s, 10 s, 20 s ... capped at 1 h, 8 attempts. */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  baseMs: 5_000,
  capMs: 3_600_000,
  maxAttempts: 8,
};

/** The demo profile from the spec: 1 s, 2 s, 4 s ... capped at 20 s, 6 attempts. */
export const DEMO_RETRY_POLICY: RetryPolicy = { baseMs: 1_000, capMs: 20_000, maxAttempts: 6 };

/** A source of numbers in [0, 1). Injectable so tests are deterministic. */
export type Random = () => number;

/** The un-jittered delay for retry number `n` (1-based). */
export function exponentialMs(n: number, policy: RetryPolicy): number {
  if (!Number.isInteger(n) || n < 1) throw new Error('retry number must be a whole number >= 1');
  // 2 ** (n - 1) grows fast; cap the exponent first so a huge n cannot overflow to Infinity.
  const exp = policy.baseMs * 2 ** Math.min(n - 1, 52);
  return Math.min(policy.capMs, exp);
}

/** Equal jitter: somewhere in [exp/2, exp]. */
export function backoffDelayMs(
  n: number,
  policy: RetryPolicy,
  random: Random = Math.random,
): number {
  const exp = exponentialMs(n, policy);
  return Math.round(exp / 2 + random() * (exp / 2));
}

/**
 * The delay before retry `n`, honouring a receiver's `Retry-After` (429/503): the longer of the two,
 * never more than the cap (BUILD_SPEC 5.4).
 */
export function retryDelayMs(
  n: number,
  policy: RetryPolicy,
  options: { random?: Random; retryAfterMs?: number | null } = {},
): number {
  const computed = backoffDelayMs(n, policy, options.random);
  const wanted = Math.max(computed, options.retryAfterMs ?? 0);
  return Math.min(policy.capMs, wanted);
}

/**
 * Parses a `Retry-After` header: delay-seconds (`120`) or an HTTP date. Returns milliseconds from
 * `nowMs`, or null if absent or unparseable.
 */
export function parseRetryAfter(header: string | null | undefined, nowMs: number): number | null {
  if (header === null || header === undefined) return null;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - nowMs);
}

/** A small seeded PRNG (mulberry32) for deterministic tests and scripts. Not for security. */
export function seededRandom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
