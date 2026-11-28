import { describe, expect, it } from '@jest/globals';
import {
  backoffDelayMs,
  DEFAULT_RETRY_POLICY,
  DEMO_RETRY_POLICY,
  exponentialMs,
  parseRetryAfter,
  retryDelayMs,
  seededRandom,
} from '../src/backoff';

describe('exponential backoff with equal jitter', () => {
  it('doubles from the base and stops at the cap (defaults: 5 s ... 1 h)', () => {
    const exp = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) =>
      exponentialMs(n, DEFAULT_RETRY_POLICY),
    );
    expect(exp.slice(0, 8)).toEqual([
      5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 640_000,
    ]);
    expect(exp.at(-1)).toBe(3_600_000);
    // Monotonic: never shrinks.
    for (let i = 1; i < exp.length; i += 1) expect(exp[i]).toBeGreaterThanOrEqual(exp[i - 1] ?? 0);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'retry %i stays within [exp/2, exp] for 1 000 random draws',
    (n) => {
      const random = seededRandom(n);
      const exp = exponentialMs(n, DEFAULT_RETRY_POLICY);
      for (let i = 0; i < 1_000; i += 1) {
        const delay = backoffDelayMs(n, DEFAULT_RETRY_POLICY, random);
        expect(delay).toBeGreaterThanOrEqual(exp / 2);
        expect(delay).toBeLessThanOrEqual(exp);
      }
    },
  );

  it('the random draw maps to the ends of the range', () => {
    expect(backoffDelayMs(3, DEFAULT_RETRY_POLICY, () => 0)).toBe(10_000);
    expect(backoffDelayMs(3, DEFAULT_RETRY_POLICY, () => 0.999_999)).toBe(20_000);
  });

  it('is deterministic with a seeded RNG (same seed, same schedule)', () => {
    const schedule = (seed: number) => {
      const random = seededRandom(seed);
      return [1, 2, 3, 4, 5, 6].map((n) => backoffDelayMs(n, DEMO_RETRY_POLICY, random));
    };
    expect(schedule(42)).toEqual(schedule(42));
    expect(schedule(42)).not.toEqual(schedule(43));
  });

  it('spreads a herd: 1 000 failures at once do not retry at the same millisecond', () => {
    const random = seededRandom(7);
    const delays = new Set(
      Array.from({ length: 1_000 }, () => backoffDelayMs(4, DEFAULT_RETRY_POLICY, random)),
    );
    expect(delays.size).toBeGreaterThan(900);
  });

  it('the demo profile is 1 s, 2 s, 4 s ... capped at 20 s, 6 attempts', () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => exponentialMs(n, DEMO_RETRY_POLICY))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 20_000,
    ]);
    expect(DEMO_RETRY_POLICY.maxAttempts).toBe(6);
    expect(DEFAULT_RETRY_POLICY.maxAttempts).toBe(8);
  });

  it('a huge retry number does not overflow', () => {
    expect(exponentialMs(10_000, DEFAULT_RETRY_POLICY)).toBe(3_600_000);
  });

  it('rejects a retry number below 1', () => {
    expect(() => exponentialMs(0, DEFAULT_RETRY_POLICY)).toThrow();
    expect(() => exponentialMs(1.5, DEFAULT_RETRY_POLICY)).toThrow();
  });
});

describe('Retry-After', () => {
  const now = Date.parse('2026-11-28T10:00:00Z');

  it('parses delay-seconds and HTTP dates', () => {
    expect(parseRetryAfter('120', now)).toBe(120_000);
    expect(parseRetryAfter('Sat, 28 Nov 2026 10:00:30 GMT', now)).toBe(30_000);
    expect(parseRetryAfter('Sat, 28 Nov 2026 09:00:00 GMT', now)).toBe(0); // in the past
    expect(parseRetryAfter(null, now)).toBeNull();
    expect(parseRetryAfter('soon', now)).toBeNull();
  });

  it('uses the longer of backoff and Retry-After, capped at the cap', () => {
    const policy = { baseMs: 1_000, capMs: 20_000, maxAttempts: 6 };
    expect(retryDelayMs(1, policy, { random: () => 0, retryAfterMs: 7_000 })).toBe(7_000);
    expect(retryDelayMs(3, policy, { random: () => 0, retryAfterMs: 1_000 })).toBe(2_000);
    expect(retryDelayMs(1, policy, { random: () => 0, retryAfterMs: 3_600_000 })).toBe(20_000);
    expect(retryDelayMs(1, policy, { random: () => 0 })).toBe(500);
  });
});
