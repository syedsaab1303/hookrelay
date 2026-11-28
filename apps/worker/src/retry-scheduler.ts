import {
  enqueueDeliveries,
  popDueRetries,
  type Logger,
  type Pool,
  type Redis,
} from '@hookrelay/core';

/**
 * Retry scheduler (BUILD_SPEC 5.4): every ~500 ms, atomically pop the retries that are due from the
 * Redis sorted set and put each one back on Kafka THROUGH THE OUTBOX (reason "retry"), the same path
 * a new event takes. Only deliveries still `retrying` in PostgreSQL are enqueued; anything that was
 * delivered, parked or replayed in the meantime is simply dropped.
 *
 * Crash after the pop but before the outbox insert: the ids are gone from Redis, but their rows are
 * `retrying` and overdue, so the reconciler re-enqueues them. Loss is impossible; delay is bounded.
 */

export interface SchedulerDeps {
  pool: Pool;
  redis: Redis;
  batchSize: number;
  now?: () => number;
}

export async function runSchedulerOnce(
  deps: SchedulerDeps,
): Promise<{ popped: number; enqueued: number }> {
  const ids = await popDueRetries(deps.redis, (deps.now ?? Date.now)(), deps.batchSize);
  if (ids.length === 0) return { popped: 0, enqueued: 0 };
  const enqueued = await enqueueDeliveries(deps.pool, ids, 'retry', { onlyStatus: 'retrying' });
  return { popped: ids.length, enqueued: enqueued.length };
}

export interface Loop {
  stop(): Promise<void>;
}

export function startRetryScheduler(
  deps: SchedulerDeps & { logger: Logger; pollMs: number },
): Loop {
  const logger = deps.logger.child({ loop: 'retry-scheduler' });
  return startLoop(
    async () => {
      const { popped, enqueued } = await runSchedulerOnce(deps);
      if (popped > 0) logger.info({ popped, enqueued }, 'due retries enqueued');
      return popped === deps.batchSize ? 0 : deps.pollMs; // a full batch: there may be more, go again now
    },
    {
      logger,
      errorDelayMs: deps.pollMs * 10,
      what: 'retry scheduler tick failed; due retries stay in Redis or are picked up by the reconciler',
    },
  );
}

/**
 * Runs `tick` forever. `tick` returns how long to wait before the next run. A failing tick is logged
 * and retried after `errorDelayMs`. `stop()` waits for the running tick to finish.
 */
export function startLoop(
  tick: () => Promise<number>,
  options: { logger: Logger; errorDelayMs: number; what: string },
): Loop {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> = Promise.resolve();

  const run = async () => {
    let delay = options.errorDelayMs;
    try {
      delay = await tick();
    } catch (err) {
      options.logger.warn({ err }, options.what);
    }
    if (!stopped) timer = setTimeout(schedule, delay);
  };
  const schedule = () => {
    current = run();
  };
  schedule();

  return {
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      await current;
    },
  };
}
