import { luaScript, runLua, type Redis } from './redis';

/**
 * Per-endpoint circuit breaker in a Redis hash `cb:<endpoint_id>` (BUILD_SPEC 5.8).
 *
 *   closed ──(N consecutive failures)──► open ──(cooldown over)──► half_open ──probe ok──► closed
 *                                         ▲                            │
 *                                         └────────probe failed────────┘  (cooldown doubles)
 *
 * - closed: everything goes through; failures are counted, a success resets the count.
 * - open: NO calls to the endpoint. Deliveries are deferred until `open_until` (no attempt used).
 * - half_open: exactly ONE probe request goes through (the Lua script hands out a single "probe
 *   ticket"); everyone else waits. Probe success closes the breaker; failure re-opens it with a
 *   longer cooldown (30 s, 60 s, 120 s ... max 10 min, plus jitter).
 * Hash fields: state, failures, opens (re-opens in a row), open_until, probe_until (epoch ms).
 */
export const breakerKey = (endpointId: string) => `cb:${endpointId}`;

export type BreakerState = 'closed' | 'open' | 'half_open';

export interface BreakerConfig {
  /** Consecutive failed attempts that open the breaker (default 5). */
  failureThreshold: number;
  /** First cooldown (default 30 s); doubles on every re-open. */
  cooldownMs: number;
  maxCooldownMs: number;
  /** How long the probe ticket is held. If the probing worker dies, a new probe is allowed after it. */
  probeTimeoutMs: number;
}

export const DEFAULT_BREAKER_CONFIG: BreakerConfig = {
  failureThreshold: 5,
  cooldownMs: 30_000,
  maxCooldownMs: 600_000,
  probeTimeoutMs: 60_000,
};

/**
 * Times come back RELATIVE ("retry in N ms"), never as Redis timestamps: the Redis clock and the
 * worker's clock can differ (Docker VMs drift), and a relative wait is correct on any clock.
 */
export type BreakerDecision =
  | { allowed: true; probe: boolean }
  | { allowed: false; state: 'open' | 'half_open'; retryInMs: number };

const ALLOW = luaScript(`
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local state = redis.call('HGET', KEYS[1], 'state')
if not state or state == 'closed' then
  return {1, 0, 0}
end
if state == 'open' then
  local open_until = tonumber(redis.call('HGET', KEYS[1], 'open_until') or '0')
  if now < open_until then
    return {0, open_until - now, 1}
  end
  redis.call('HSET', KEYS[1], 'state', 'half_open', 'probe_until', tostring(now + tonumber(ARGV[1])))
  return {1, 1, 0}
end
local probe_until = tonumber(redis.call('HGET', KEYS[1], 'probe_until') or '0')
if now < probe_until then
  return {0, probe_until - now, 2}
end
redis.call('HSET', KEYS[1], 'probe_until', tostring(now + tonumber(ARGV[1])))
return {1, 1, 0}
`);

/** Asks the breaker whether a call may go out now. `allowed + probe` = you are the one probe. */
export async function breakerAllow(
  redis: Redis,
  endpointId: string,
  config: BreakerConfig,
): Promise<BreakerDecision> {
  const result = await runLua(redis, ALLOW, [breakerKey(endpointId)], [config.probeTimeoutMs]);
  const [allowed = 1, value = 0, state = 0] = Array.isArray(result) ? result.map(Number) : [];
  if (allowed === 1) return { allowed: true, probe: value === 1 };
  return { allowed: false, state: state === 2 ? 'half_open' : 'open', retryInMs: value };
}

// ARGV: 1 success (1/0), 2 threshold, 3 cooldown, 4 max cooldown, 5 jitter in [0,1)
const RECORD = luaScript(`
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
if ARGV[1] == '1' then
  redis.call('DEL', KEYS[1])
  return {'closed', 0}
end
local state = redis.call('HGET', KEYS[1], 'state') or 'closed'
local function open()
  local opens = redis.call('HINCRBY', KEYS[1], 'opens', 1)
  local cooldown = math.min(tonumber(ARGV[4]), tonumber(ARGV[3]) * (2 ^ (opens - 1)))
  cooldown = math.floor(cooldown + cooldown * 0.1 * tonumber(ARGV[5]))
  redis.call('HSET', KEYS[1], 'state', 'open', 'open_until', tostring(now + cooldown), 'failures', '0')
  redis.call('HDEL', KEYS[1], 'probe_until')
  redis.call('PEXPIRE', KEYS[1], 86400000)
  return {'open', cooldown}
end
if state == 'half_open' then
  return open()
end
if state == 'open' then
  return {'open', math.max(0, tonumber(redis.call('HGET', KEYS[1], 'open_until') or '0') - now)}
end
local failures = redis.call('HINCRBY', KEYS[1], 'failures', 1)
redis.call('PEXPIRE', KEYS[1], 86400000)
if failures >= tonumber(ARGV[2]) then
  return open()
end
return {'closed', 0}
`);

/**
 * Reports the result of a call. Success (any state) closes the breaker and forgets the history.
 * A failure counts towards opening, or re-opens a half-open breaker. Late failures while open are
 * ignored. `random` adds up to 10 % jitter to the cooldown, so many breakers do not reopen together.
 */
export async function breakerRecord(
  redis: Redis,
  endpointId: string,
  success: boolean,
  config: BreakerConfig,
  random: () => number = Math.random,
): Promise<{ state: BreakerState; cooldownMs: number }> {
  const result = await runLua(
    redis,
    RECORD,
    [breakerKey(endpointId)],
    [
      success ? '1' : '0',
      config.failureThreshold,
      config.cooldownMs,
      config.maxCooldownMs,
      random(),
    ],
  );
  const [state, cooldown] = Array.isArray(result) ? (result as unknown[]) : ['closed', 0];
  return { state: state === 'open' ? 'open' : 'closed', cooldownMs: Number(cooldown) };
}

export interface BreakerSnapshot {
  state: BreakerState;
  failures: number;
  openUntil: Date | null;
}

/** Current state of several breakers (for the API). Missing = closed. */
export async function breakerSnapshots(
  redis: Redis,
  endpointIds: readonly string[],
): Promise<Map<string, BreakerSnapshot>> {
  const snapshots = new Map<string, BreakerSnapshot>();
  if (endpointIds.length === 0) return snapshots;
  const pipeline = redis.pipeline();
  for (const id of endpointIds) pipeline.hmget(breakerKey(id), 'state', 'failures', 'open_until');
  const results = (await pipeline.exec()) ?? [];
  endpointIds.forEach((id, i) => {
    const [err, value] = results[i] ?? [null, null];
    if (err) throw err;
    const [state, failures, openUntil] = (value as (string | null)[] | null) ?? [];
    snapshots.set(id, {
      state: state === 'open' || state === 'half_open' ? state : 'closed',
      failures: Number(failures ?? 0),
      openUntil: openUntil ? new Date(Number(openUntil)) : null,
    });
  });
  return snapshots;
}
