import { query, TOPICS, type KafkaAdmin, type Pool, type Redis } from '@hookrelay/core';

/**
 * A readiness check answers "can this process do useful work right now?".
 * It resolves when the dependency is usable and throws (or rejects) when it is not.
 */
export interface ReadinessCheck {
  name: string;
  check: () => Promise<void>;
}

export interface CheckOutcome {
  name: string;
  ok: boolean;
  latencyMs: number;
  /** Internal detail for logs only. Never sent to the HTTP caller. */
  error?: Error;
}

/** Runs all checks in parallel; a check that does not finish within `timeoutMs` counts as failed. */
export async function runReadinessChecks(
  checks: readonly ReadinessCheck[],
  timeoutMs: number,
): Promise<CheckOutcome[]> {
  return Promise.all(
    checks.map(async ({ name, check }) => {
      const started = performance.now();
      try {
        await withTimeout(check(), timeoutMs, name);
        return { name, ok: true, latencyMs: Math.round(performance.now() - started) };
      } catch (err) {
        return {
          name,
          ok: false,
          latencyMs: Math.round(performance.now() - started),
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    }),
  );
}

async function withTimeout(work: Promise<void>, timeoutMs: number, name: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${name} check timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function postgresCheck(pool: Pool): ReadinessCheck {
  return {
    name: 'postgres',
    check: async () => {
      await query(pool, 'SELECT 1');
    },
  };
}

export function redisCheck(redis: Redis): ReadinessCheck {
  return {
    name: 'redis',
    check: async () => {
      // Rejects if Redis is unreachable (the client fails fast, see createRedis).
      await redis.ping();
    },
  };
}

/** Kafka is ready when the broker answers and HookRelay's topics exist (they are created by an init script). */
export function kafkaCheck(admin: KafkaAdmin, timeoutMs: number): ReadinessCheck {
  let connecting: Promise<void> | undefined;
  return {
    name: 'kafka',
    check: async () => {
      // Connect lazily on first use, and retry on the next check if connecting failed.
      connecting ??= admin.connect().catch((err: unknown) => {
        connecting = undefined;
        throw err;
      });
      await connecting;
      const topics = await admin.listTopics({ timeout: timeoutMs });
      const missing = Object.values(TOPICS).filter((topic) => !topics.includes(topic));
      if (missing.length > 0) throw new Error(`missing Kafka topics: ${missing.join(', ')}`);
    },
  };
}
