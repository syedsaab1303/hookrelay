import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  breakerAllow,
  breakerRecord,
  breakerSnapshots,
  createRedis,
  popDueRetries,
  RETRY_SCHEDULE_KEY,
  scheduleRetry,
  takeToken,
  type BreakerConfig,
  type Redis,
} from '../src';

/**
 * Integration: the Lua scripts against a real Redis, under a private key prefix (never dev data).
 */
describe('Redis scripts', () => {
  const prefix = `test-core-${Date.now()}:`;
  let redis: Redis;
  let other: Redis; // a second client = a second worker process

  beforeAll(() => {
    const url = process.env['REDIS_URL'];
    if (!url) throw new Error('REDIS_URL must be set for integration tests');
    redis = createRedis(url, { onError: () => {}, keyPrefix: prefix });
    other = createRedis(url, { onError: () => {}, keyPrefix: prefix });
  });

  afterAll(async () => {
    const raw = createRedis(process.env['REDIS_URL'] ?? '', { onError: () => {} });
    const keys = await raw.keys(`${prefix}*`);
    if (keys.length > 0) await raw.del(...keys);
    await Promise.all([raw.quit(), redis.quit(), other.quit()]);
  });

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  describe('retry schedule (sorted set + atomic Lua pop)', () => {
    it('pops only what is due, in due order, and removes it', async () => {
      await redis.del(RETRY_SCHEDULE_KEY);
      const now = Date.now();
      await scheduleRetry(redis, 'late', now + 60_000);
      await scheduleRetry(redis, 'second', now - 1_000);
      await scheduleRetry(redis, 'first', now - 5_000);

      expect(await popDueRetries(redis, now, 10)).toEqual(['first', 'second']);
      expect(await popDueRetries(redis, now, 10)).toEqual([]); // removed
      expect(await redis.zrange(RETRY_SCHEDULE_KEY, '0', '-1')).toEqual(['late']);
    });

    it('scheduling the same delivery again moves it instead of duplicating it', async () => {
      await redis.del(RETRY_SCHEDULE_KEY);
      await scheduleRetry(redis, 'd1', 1_000);
      await scheduleRetry(redis, 'd1', 5_000);
      expect(await redis.zrange(RETRY_SCHEDULE_KEY, '0', '-1', 'WITHSCORES')).toEqual([
        'd1',
        '5000',
      ]);
    });

    it('respects the batch limit', async () => {
      await redis.del(RETRY_SCHEDULE_KEY);
      for (let i = 0; i < 5; i += 1) await scheduleRetry(redis, `m${i}`, i);
      expect(await popDueRetries(redis, 100, 2)).toEqual(['m0', 'm1']);
      expect(await redis.zcard(RETRY_SCHEDULE_KEY)).toBe(3);
    });

    it('two schedulers popping at the same time never get the same member', async () => {
      await redis.del(RETRY_SCHEDULE_KEY);
      const ids = Array.from({ length: 200 }, (_, i) => `id-${i}`);
      for (const id of ids) await scheduleRetry(redis, id, 0);

      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          popDueRetries(i % 2 === 0 ? redis : other, Date.now(), 15),
        ),
      );
      const popped = results.flat();
      expect(new Set(popped).size).toBe(popped.length); // no member twice
      expect(popped.sort()).toEqual([...ids].sort());
    });

    it('uses the key prefix (tests and e2e runs never see each other)', async () => {
      const raw = createRedis(process.env['REDIS_URL'] ?? '', { onError: () => {} });
      await scheduleRetry(redis, 'prefixed', 1);
      expect(await raw.zscore(`${prefix}${RETRY_SCHEDULE_KEY}`, 'prefixed')).toBe('1');
      await raw.quit();
    });
  });

  describe('token bucket (rate limiter)', () => {
    it('allows a burst, then refuses with a retry-after, then refills over time', async () => {
      const endpoint = randomUUID();
      const limit = { ratePerSec: 10, burst: 3 };
      const first = await Promise.all([1, 2, 3].map(() => takeToken(redis, endpoint, limit)));
      expect(first.every((d) => d.allowed)).toBe(true);

      const refused = await takeToken(redis, endpoint, limit);
      expect(refused.allowed).toBe(false);
      expect(refused.retryAfterMs).toBeGreaterThan(0);
      expect(refused.retryAfterMs).toBeLessThanOrEqual(100); // 10/s = one token per 100 ms

      await sleep(250); // at least 2.5 tokens back (more if the machine is slow), never above burst
      const refill = await Promise.all([1, 2, 3, 4].map(() => takeToken(redis, endpoint, limit)));
      const allowed = refill.filter((d) => d.allowed).length;
      expect(allowed).toBeGreaterThanOrEqual(2);
      expect(allowed).toBeLessThanOrEqual(limit.burst);
    });

    it('two workers share one bucket: together they never exceed burst + rate', async () => {
      const endpoint = randomUUID();
      const limit = { ratePerSec: 20, burst: 5 };
      // The bucket refills on Redis's clock (TIME), so the window is measured on that clock too.
      // Docker Desktop's VM clock can step by hundreds of ms (seen: -615 ms, later +88 ms); a step
      // inside a window measured on the host clock looked like extra tokens.
      const redisNow = async () => {
        const [seconds, micros] = await redis.time();
        return Number(seconds) * 1000 + Number(micros) / 1000;
      };
      const started = Date.now();
      const redisStarted = await redisNow();
      let allowed = 0;
      // Both "workers" hammer the bucket for ~1 s.
      while (Date.now() - started < 1_000) {
        const decisions = await Promise.all([
          takeToken(redis, endpoint, limit),
          takeToken(other, endpoint, limit),
        ]);
        allowed += decisions.filter((d) => d.allowed).length;
      }
      const elapsed = ((await redisNow()) - redisStarted) / 1000;
      expect(allowed).toBeGreaterThanOrEqual(limit.burst);
      expect(allowed).toBeLessThanOrEqual(limit.burst + Math.ceil(limit.ratePerSec * elapsed) + 1);
    });
  });

  describe('circuit breaker', () => {
    const config: BreakerConfig = {
      failureThreshold: 3,
      cooldownMs: 300,
      maxCooldownMs: 1_000,
      probeTimeoutMs: 2_000,
    };
    const noJitter = () => 0;

    it('closed -> open after N consecutive failures; a success in between resets the count', async () => {
      const endpoint = randomUUID();
      await breakerRecord(redis, endpoint, false, config, noJitter);
      await breakerRecord(redis, endpoint, false, config, noJitter);
      await breakerRecord(redis, endpoint, true, config, noJitter); // reset
      await breakerRecord(redis, endpoint, false, config, noJitter);
      await breakerRecord(redis, endpoint, false, config, noJitter);
      expect(await breakerAllow(redis, endpoint, config)).toEqual({ allowed: true, probe: false });

      const opened = await breakerRecord(redis, endpoint, false, config, noJitter);
      expect(opened).toEqual({ state: 'open', cooldownMs: config.cooldownMs });
      const denied = await breakerAllow(redis, endpoint, config);
      expect(denied).toMatchObject({ allowed: false, state: 'open' });
      if (!denied.allowed) {
        expect(denied.retryInMs).toBeGreaterThan(0);
        expect(denied.retryInMs).toBeLessThanOrEqual(config.cooldownMs);
      }
      expect((await breakerSnapshots(redis, [endpoint])).get(endpoint)?.state).toBe('open');
    });

    async function openBreaker(endpoint: string) {
      for (let i = 0; i < config.failureThreshold; i += 1) {
        await breakerRecord(redis, endpoint, false, config, noJitter);
      }
    }

    it('after the cooldown, EXACTLY ONE probe is let through (10 workers asking at once)', async () => {
      const endpoint = randomUUID();
      await openBreaker(endpoint);
      await sleep(config.cooldownMs + 50);

      const decisions = await Promise.all(
        Array.from({ length: 10 }, (_, i) => breakerAllow(i % 2 ? redis : other, endpoint, config)),
      );
      expect(decisions.filter((d) => d.allowed)).toEqual([{ allowed: true, probe: true }]);
      expect(decisions.filter((d) => !d.allowed && d.state === 'half_open')).toHaveLength(9);
    });

    it('probe success -> closed and the history is forgotten', async () => {
      const endpoint = randomUUID();
      await openBreaker(endpoint);
      await sleep(config.cooldownMs + 50);
      expect(await breakerAllow(redis, endpoint, config)).toEqual({ allowed: true, probe: true });

      expect((await breakerRecord(redis, endpoint, true, config)).state).toBe('closed');
      expect(await breakerAllow(redis, endpoint, config)).toEqual({ allowed: true, probe: false });
      expect((await breakerSnapshots(redis, [endpoint])).get(endpoint)).toEqual({
        state: 'closed',
        failures: 0,
        openUntil: null,
      });
    });

    it('probe failure -> open again with a doubled cooldown (capped)', async () => {
      const endpoint = randomUUID();
      await breakerRecord(redis, endpoint, false, config, noJitter);
      await breakerRecord(redis, endpoint, false, config, noJitter);
      const first = await breakerRecord(redis, endpoint, false, config, noJitter);
      expect(first.cooldownMs).toBe(config.cooldownMs);

      await sleep(config.cooldownMs + 50);
      expect(await breakerAllow(redis, endpoint, config)).toEqual({ allowed: true, probe: true });
      const reopened = await breakerRecord(redis, endpoint, false, config, noJitter);
      expect(reopened).toEqual({ state: 'open', cooldownMs: config.cooldownMs * 2 }); // doubled

      // Keep failing probes: 300 -> 600 -> 1000 (capped at maxCooldownMs).
      await redis.hset(`cb:${endpoint}`, 'state', 'half_open');
      expect((await breakerRecord(redis, endpoint, false, config, noJitter)).cooldownMs).toBe(
        config.maxCooldownMs,
      );
    });

    it('a probe that never reports back frees the ticket after probeTimeoutMs', async () => {
      const endpoint = randomUUID();
      const quick = { ...config, probeTimeoutMs: 1_000 };
      await openBreaker(endpoint);
      await sleep(config.cooldownMs + 50);
      expect(await breakerAllow(redis, endpoint, quick)).toEqual({ allowed: true, probe: true });
      expect((await breakerAllow(redis, endpoint, quick)).allowed).toBe(false);
      await sleep(1_100); // the prober "crashed"
      expect(await breakerAllow(redis, endpoint, quick)).toEqual({ allowed: true, probe: true });
    });

    it('an unknown endpoint is closed', async () => {
      const endpoint = randomUUID();
      expect(await breakerAllow(redis, endpoint, config)).toEqual({ allowed: true, probe: false });
      expect((await breakerSnapshots(redis, [endpoint])).get(endpoint)?.state).toBe('closed');
    });
  });
});
