import { describe, expect, it } from '@jest/globals';
import { loadConfig } from '@hookrelay/core';
import { workerConfigSchema } from '../src/config';

const env = {
  DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  KAFKA_BROKERS: 'localhost:9094',
};

describe('worker config', () => {
  it('generates a WORKER_ID that is unique per process when none is given', () => {
    const config = loadConfig(workerConfigSchema, env);
    expect(config.WORKER_ID).toMatch(new RegExp(`-${process.pid}$`));
  });

  it('uses WORKER_ID from the environment when given', () => {
    const config = loadConfig(workerConfigSchema, { ...env, WORKER_ID: 'worker-a' });
    expect(config.WORKER_ID).toBe('worker-a');
  });
});
