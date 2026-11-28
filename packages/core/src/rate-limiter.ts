import { luaScript, runLua, type Redis } from './redis';

/**
 * Per-endpoint rate limit: a token bucket in Redis (BUILD_SPEC 5.7).
 *
 * Picture a bucket that holds at most `burst` tokens and refills at `ratePerSec` tokens per second.
 * Each delivery attempt takes one token; no token = wait. Short bursts are fine (up to `burst` at
 * once), but the long-run rate can never exceed `ratePerSec`, no matter how many workers there are,
 * because they all share the one bucket in Redis.
 *
 * The whole check runs in Lua (atomic: two workers cannot both take the last token) and uses Redis's
 * own clock (TIME), so workers with different clocks still agree.
 */
export const rateLimitKey = (endpointId: string) => `rl:${endpointId}`;

const TAKE_TOKEN = luaScript(`
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local rate = tonumber(ARGV[1])
local burst = tonumber(ARGV[2])
local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts = tonumber(state[2])
if tokens == nil or ts == nil then
  tokens = burst
  ts = now
end
tokens = math.min(burst, tokens + math.max(0, now - ts) * rate / 1000)
local allowed = 0
local retry_after = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  retry_after = math.ceil((1 - tokens) * 1000 / rate)
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now))
redis.call('PEXPIRE', KEYS[1], math.ceil(burst * 1000 / rate) + 60000)
return {allowed, retry_after}
`);

export interface RateLimit {
  ratePerSec: number;
  burst: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** When not allowed: how long until the next token (milliseconds). */
  retryAfterMs: number;
}

export async function takeToken(
  redis: Redis,
  endpointId: string,
  limit: RateLimit,
): Promise<RateLimitDecision> {
  const result = await runLua(
    redis,
    TAKE_TOKEN,
    [rateLimitKey(endpointId)],
    [limit.ratePerSec, limit.burst],
  );
  const [allowed, retryAfter] = Array.isArray(result) ? result.map(Number) : [1, 0];
  return { allowed: allowed === 1, retryAfterMs: retryAfter ?? 0 };
}
