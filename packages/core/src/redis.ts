import { Redis } from 'ioredis';

export type { Redis };

export interface RedisOptions {
  /** Called on connection errors. ioredis keeps reconnecting in the background. */
  onError: (err: Error) => void;
}

/** Creates the Redis client. One client per process for commands. */
export function createRedis(url: string, options: RedisOptions): Redis {
  const redis = new Redis(url, {
    connectTimeout: 5_000,
    // Fail a command quickly when Redis is down instead of queueing it for a long time.
    // The rate limiter and breaker (M4) rely on this to "fail open" fast.
    maxRetriesPerRequest: 1,
  });
  redis.on('error', options.onError);
  return redis;
}
