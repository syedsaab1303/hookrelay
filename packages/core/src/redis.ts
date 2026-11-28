import { createHash } from 'node:crypto';
import { Redis } from 'ioredis';

export type { Redis };

export interface RedisOptions {
  /** Called on connection errors. ioredis keeps reconnecting in the background. */
  onError: (err: Error) => void;
  /**
   * Prepended to every key, including the KEYS of Lua scripts (REDIS_KEY_PREFIX). Empty in normal
   * use; tests and e2e runs use their own prefix, so they never touch the dev data.
   */
  keyPrefix?: string;
  /** Do not connect until the first command (unit tests that never use Redis). */
  lazyConnect?: boolean;
}

/** Creates the Redis client. One client per process for commands. */
export function createRedis(url: string, options: RedisOptions): Redis {
  const redis = new Redis(url, {
    connectTimeout: 5_000,
    // Fail a command quickly when Redis is down instead of queueing it for a long time.
    // The rate limiter and breaker rely on this to "fail open" fast.
    maxRetriesPerRequest: 1,
    keyPrefix: options.keyPrefix ?? '',
    lazyConnect: options.lazyConnect ?? false,
  });
  redis.on('error', options.onError);
  return redis;
}

/** A Lua script and its SHA1, so it can be run with EVALSHA (sent once, then cached by Redis). */
export interface LuaScript {
  lua: string;
  sha: string;
}

export function luaScript(lua: string): LuaScript {
  return { lua, sha: createHash('sha1').update(lua).digest('hex') };
}

/**
 * Runs a Lua script atomically: Redis executes it as one step, no other command runs in between.
 * EVALSHA first; if this Redis has not seen the script yet (NOSCRIPT), EVAL sends the full text.
 */
export async function runLua(
  redis: Redis,
  script: LuaScript,
  keys: readonly string[],
  args: readonly (string | number)[],
): Promise<unknown> {
  try {
    return await redis.evalsha(script.sha, keys.length, ...keys, ...args);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('NOSCRIPT')) {
      return redis.eval(script.lua, keys.length, ...keys, ...args);
    }
    throw err;
  }
}
