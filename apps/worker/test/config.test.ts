import { describe, expect, it } from '@jest/globals';
import { loadConfig } from '@hookrelay/core';
import { workerConfigSchema } from '../src/config';

const env = {
  DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  KAFKA_BROKERS: 'localhost:9094',
  SECRET_ENC_KEY: Buffer.alloc(32, 7).toString('base64'),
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

  it('defaults the lease to 60 s, longer than the 30 s maximum endpoint timeout', () => {
    const config = loadConfig(workerConfigSchema, env);
    expect(config.LEASE_MS).toBe(60_000);
    expect(config.LEASE_MS).toBeGreaterThan(30_000);
  });

  it('needs SECRET_ENC_KEY to decrypt signing secrets', () => {
    const { SECRET_ENC_KEY: _omit, ...withoutKey } = env;
    expect(() => loadConfig(workerConfigSchema, withoutKey)).toThrow(/SECRET_ENC_KEY/);
  });
});
