import { luaScript, runLua, type Redis } from './redis';

/**
 * The retry schedule (BUILD_SPEC 5.4): ONE Redis sorted set.
 *   member = delivery id, score = when it is due (epoch milliseconds)
 * A sorted set keeps members ordered by score, so "everything due by now" is one range query, and
 * adding the same delivery again just moves it (ZADD updates the score): no duplicates.
 *
 * Redis only schedules; PostgreSQL stays the source of truth. If this set is lost (Redis flushed,
 * crashed), the reconciler finds overdue `retrying` rows in PostgreSQL and re-enqueues them.
 */
export const RETRY_SCHEDULE_KEY = 'retry:schedule';

export async function scheduleRetry(
  redis: Redis,
  deliveryId: string,
  dueAtMs: number,
): Promise<void> {
  await redis.zadd(RETRY_SCHEDULE_KEY, Math.round(dueAtMs), deliveryId);
}

/**
 * Pops up to `limit` due members ATOMICALLY: read the due range and remove it in one Lua script.
 * With ZRANGEBYSCORE then ZREM as two separate commands, two schedulers could both read the same
 * member before either removes it, and enqueue it twice.
 */
const POP_DUE = luaScript(`
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
if #due > 0 then
  redis.call('ZREM', KEYS[1], unpack(due))
end
return due
`);

export async function popDueRetries(redis: Redis, nowMs: number, limit: number): Promise<string[]> {
  const result = await runLua(redis, POP_DUE, [RETRY_SCHEDULE_KEY], [Math.floor(nowMs), limit]);
  return Array.isArray(result) ? result.map(String) : [];
}

/** Number of scheduled retries (a metric in M7). */
export function retryQueueDepth(redis: Redis): Promise<number> {
  return redis.zcard(RETRY_SCHEDULE_KEY);
}
