import { describe, expect, it } from '@jest/globals';
import { INJECTION_TEXT, modeSchema, planResponse, type Mode } from '../src/modes';

const never = () => 0.99;

describe('planResponse', () => {
  it.each<[Mode, number, Record<string, string>]>([
    [{ type: 'ok' }, 200, {}],
    [{ type: 'fail_500' }, 500, {}],
    [{ type: 'status', code: 410 }, 410, {}],
    [{ type: 'status', code: 204 }, 204, {}],
    [{ type: 'rate_limit_429', retry_after: 30 }, 429, { 'retry-after': '30' }],
    [
      { type: 'redirect_302', to: 'https://example.com/x' },
      302,
      { location: 'https://example.com/x' },
    ],
    [{ type: 'bad_signature_reject' }, 400, {}],
  ])('%j answers %i', (mode, status, headers) => {
    expect(planResponse(mode, 0, never)).toMatchObject({
      kind: 'respond',
      status,
      headers,
      delayMs: 0,
    });
  });

  it('latency answers 200 after the delay', () => {
    expect(planResponse({ type: 'latency', ms: 1500 }, 0, never)).toMatchObject({
      status: 200,
      delayMs: 1500,
    });
  });

  it('fail_first_n fails exactly n times, then succeeds', () => {
    const mode: Mode = { type: 'fail_first_n', n: 3 };
    const statuses = [0, 1, 2, 3, 4].map((served) => {
      const plan = planResponse(mode, served, never);
      return plan.kind === 'respond' ? plan.status : null;
    });
    expect(statuses).toEqual([500, 500, 500, 200, 200]);
  });

  it('flaky fails when the random draw is below p', () => {
    const mode: Mode = { type: 'flaky', p: 0.3 };
    expect(planResponse(mode, 0, () => 0.29)).toMatchObject({ status: 500 });
    expect(planResponse(mode, 0, () => 0.3)).toMatchObject({ status: 200 });
  });

  it('timeout holds the request instead of answering', () => {
    expect(planResponse({ type: 'timeout' }, 0, never)).toEqual({ kind: 'hold' });
  });

  it('injection_body returns the prompt-injection text with a 500', () => {
    expect(planResponse({ type: 'injection_body' }, 0, never)).toMatchObject({
      status: 500,
      body: INJECTION_TEXT,
    });
  });
});

describe('modeSchema', () => {
  it.each([
    [{ type: 'latency' }],
    [{ type: 'latency', ms: -1 }],
    [{ type: 'flaky', p: 2 }],
    [{ type: 'status', code: 99 }],
    [{ type: 'redirect_302', to: 'not a url' }],
    [{ type: 'ok', extra: 1 }],
    [{ type: 'explode' }],
  ])('rejects %j', (value) => {
    expect(modeSchema.safeParse(value).success).toBe(false);
  });
});
