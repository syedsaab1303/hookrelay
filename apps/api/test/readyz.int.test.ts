import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { FastifyInstance } from 'fastify';
import {
  createKafka,
  createLogger,
  createPool,
  createRedis,
  loadConfig,
  type KafkaAdmin,
  type Pool,
  type Redis,
} from '@hookrelay/core';
import { buildApp } from '../src/app';
import { apiConfigSchema } from '../src/config';
import { kafkaCheck, postgresCheck, redisCheck } from '../src/readiness';

/**
 * Integration: needs the compose stack (`docker compose up -d --wait`).
 * Proves /readyz really talks to PostgreSQL, Redis and Kafka, and that the Kafka topics exist.
 */
describe('GET /readyz against real infrastructure', () => {
  let pool: Pool;
  let redis: Redis;
  let admin: KafkaAdmin;
  let app: FastifyInstance;

  beforeAll(() => {
    const config = loadConfig(apiConfigSchema);
    const logger = createLogger({ service: 'api-int-test', level: 'silent' });
    pool = createPool(config.DATABASE_URL, {
      applicationName: 'hookrelay-test',
      onError: () => {},
    });
    redis = createRedis(config.REDIS_URL, { onError: () => {} });
    admin = createKafka({
      brokers: config.KAFKA_BROKERS,
      clientId: 'hookrelay-test',
      logger,
    }).admin();

    app = buildApp({
      logger,
      pool,
      redis,
      endpointSecurity: { secretKey: config.SECRET_ENC_KEY, devAllowHosts: [] },
      readinessTimeoutMs: 10_000,
      readinessChecks: [postgresCheck(pool), redisCheck(redis), kafkaCheck(admin, 10_000)],
    });
  });

  afterAll(async () => {
    await app.close();
    await Promise.allSettled([pool.end(), redis.quit(), admin.disconnect()]);
  });

  it('reports every dependency as ok', async () => {
    const res = await app.inject({ method: 'GET', url: '/readyz' });

    expect(res.json()).toEqual({
      status: 'ok',
      checks: { postgres: 'ok', redis: 'ok', kafka: 'ok' },
    });
    expect(res.statusCode).toBe(200);
  }, 30_000);
});
