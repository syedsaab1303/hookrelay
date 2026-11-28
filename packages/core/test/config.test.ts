import { describe, expect, it } from '@jest/globals';
import { z } from 'zod';
import {
  baseConfigSchema,
  ConfigError,
  encryptionKeySchema,
  loadConfig,
  portSchema,
} from '../src/config';

const validEnv = {
  DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  KAFKA_BROKERS: 'localhost:9094',
};

describe('loadConfig', () => {
  it('parses valid env and applies defaults', () => {
    const config = loadConfig(baseConfigSchema, validEnv);

    expect(config.NODE_ENV).toBe('development');
    expect(config.LOG_LEVEL).toBe('info');
    expect(config.KAFKA_CLIENT_ID).toBe('hookrelay');
    expect(config.KAFKA_BROKERS).toEqual(['localhost:9094']);
  });

  it('splits and trims a comma-separated broker list', () => {
    const config = loadConfig(baseConfigSchema, {
      ...validEnv,
      KAFKA_BROKERS: ' k1:9092, k2:9092 ,',
    });
    expect(config.KAFKA_BROKERS).toEqual(['k1:9092', 'k2:9092']);
  });

  it('treats empty strings as unset so defaults apply', () => {
    const config = loadConfig(baseConfigSchema, { ...validEnv, LOG_LEVEL: '' });
    expect(config.LOG_LEVEL).toBe('info');
  });

  /** Runs `fn`, expects a ConfigError, and returns its message. */
  function configErrorMessage(fn: () => unknown): string {
    try {
      fn();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      return (err as ConfigError).message;
    }
    throw new Error('expected loadConfig to throw');
  }

  it('reports every invalid variable by name', () => {
    const message = configErrorMessage(() =>
      loadConfig(baseConfigSchema, { REDIS_URL: 'http://wrong-protocol' }),
    );

    expect(message).toContain('DATABASE_URL');
    expect(message).toContain('REDIS_URL');
    expect(message).toContain('KAFKA_BROKERS');
  });

  it('never echoes the value of an invalid variable (it may be a secret)', () => {
    const secretLooking = 'not-a-url-but-a-SECRET-value';
    const message = configErrorMessage(() =>
      loadConfig(baseConfigSchema, { ...validEnv, DATABASE_URL: secretLooking }),
    );

    expect(message).toContain('DATABASE_URL');
    expect(message).not.toContain(secretLooking);
  });

  it('lets a process extend the base schema with its own variables', () => {
    const apiSchema = baseConfigSchema.extend({ API_PORT: portSchema.default(3000) });

    expect(loadConfig(apiSchema, validEnv).API_PORT).toBe(3000);
    expect(loadConfig(apiSchema, { ...validEnv, API_PORT: '8080' }).API_PORT).toBe(8080);
    expect(() => loadConfig(apiSchema, { ...validEnv, API_PORT: '70000' })).toThrow(ConfigError);
  });

  it('validates an encryption key: base64 that decodes to exactly 32 bytes', () => {
    const schema = z.object({ KEY: encryptionKeySchema });
    const good = Buffer.alloc(32, 7).toString('base64');

    expect(loadConfig(schema, { KEY: good }).KEY).toHaveLength(32);
    expect(configErrorMessage(() => loadConfig(schema, { KEY: 'short' }))).toContain('KEY');
    expect(
      configErrorMessage(() => loadConfig(schema, { KEY: Buffer.alloc(16).toString('base64') })),
    ).toContain('32 bytes');
  });

  it('returns a frozen object', () => {
    const config = loadConfig(z.object({ A: z.string() }), { A: 'x' });
    expect(Object.isFrozen(config)).toBe(true);
  });
});
