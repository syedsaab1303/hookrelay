import { describe, expect, it } from '@jest/globals';
import { Writable } from 'node:stream';
import { createLogger } from '../src/logger';

/** Collects log lines written by pino into memory. */
function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      callback();
    },
  });
  return { lines, stream };
}

describe('createLogger', () => {
  it('writes JSON lines with service name, level label and ISO time', () => {
    const { lines, stream } = capture();
    const logger = createLogger({ service: 'test-svc', level: 'info' }, stream);

    logger.info({ delivery_id: 'd1' }, 'hello');

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      service: 'test-svc',
      level: 'info',
      msg: 'hello',
      delivery_id: 'd1',
    });
    expect(typeof lines[0]?.['time']).toBe('string');
  });

  it('redacts secrets and payloads even if someone logs them by mistake', () => {
    const { lines, stream } = capture();
    const logger = createLogger({ service: 'test-svc', level: 'info' }, stream);

    logger.info(
      {
        endpoint: { secret: 'whsec_abc', url: 'https://example.com' },
        event: { payload: { card: '4242' } },
        req: { headers: { authorization: 'Bearer hr_live_xyz' } },
      },
      'oops',
    );

    const line = JSON.stringify(lines[0]);
    expect(line).not.toContain('whsec_abc');
    expect(line).not.toContain('4242');
    expect(line).not.toContain('hr_live_xyz');
    expect(line).toContain('https://example.com');
    expect(line).toContain('[REDACTED]');
  });

  it('respects the log level', () => {
    const { lines, stream } = capture();
    const logger = createLogger({ service: 'test-svc', level: 'warn' }, stream);

    logger.info('dropped');
    logger.warn('kept');

    expect(lines.map((l) => l['msg'])).toEqual(['kept']);
  });
});
