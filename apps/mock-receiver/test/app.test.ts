import { describe, expect, it } from '@jest/globals';
import { createLogger } from '@hookrelay/core';
import { buildReceiver } from '../src/app';

describe('mock receiver', () => {
  it('answers its health check', async () => {
    const app = buildReceiver({
      logger: createLogger({ service: 'receiver-test', level: 'silent' }),
    });

    const res = await app.inject({ method: 'GET', url: '/healthz' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    await app.close();
  });
});
