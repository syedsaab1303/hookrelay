import { describe, expect, it } from '@jest/globals';
import { sign, verify, WEBHOOK_TOLERANCE_SECONDS, type VerifyInput } from '../src/signing';

/**
 * Tests for sign() / verify() (packages/core/src/signing.ts).
 *
 * Known-answer vectors. They were computed once, outside this repo, with a plain node:crypto HMAC.
 * That one-off script first reproduced REFERENCE (the test vector published by the Standard Webhooks
 * project) exactly, which shows the formula matches the spec; only then were A and B computed with it.
 * See docs/DECISIONS.md (ADR-026).
 */
const REFERENCE = {
  secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
  msgId: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
  timestamp: 1614265330,
  body: '{"test": 2432232314}',
  signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
};

/** HookRelay-shaped vectors: `msg_<event_id>`, and a body with non-ASCII text (UTF-8 matters). */
const MSG_ID = 'msg_0b6f2d0e-5d43-4c1e-9a55-3f1f6c2b7a10';
const TIMESTAMP = 1795000000;
const BODY = '{"order_id":"ord_42","amount":49900,"currency":"INR","note":"chai ☕"}';
/** Key bytes 0x00..0x1f. */
const SECRET_A = 'whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
const SIG_A = 'v1,PhjS0/7GUYWdWoKIUeFB41Yvtrq7E7Vrr60eXkGlxpg=';
/** Key bytes 0xff..0xe0 (its base64 contains `+` and `/`). */
const SECRET_B = 'whsec_//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=';
const SIG_B = 'v1,7ypQlrQrUIGzLJOp5auRrc7dJDG5xJEYkMe3xu14SZE=';

describe('sign()', () => {
  it('matches the Standard Webhooks reference vector', () => {
    expect(
      sign({
        msgId: REFERENCE.msgId,
        timestamp: REFERENCE.timestamp,
        body: REFERENCE.body,
        secrets: [REFERENCE.secret],
      }),
    ).toBe(REFERENCE.signature);
  });

  it('matches the HookRelay vectors (UTF-8 body, base64 key with + and /)', () => {
    const base = { msgId: MSG_ID, timestamp: TIMESTAMP, body: BODY };
    expect(sign({ ...base, secrets: [SECRET_A] })).toBe(SIG_A);
    expect(sign({ ...base, secrets: [SECRET_B] })).toBe(SIG_B);
  });

  it('emits one signature per secret, space-separated, in order (secret rotation)', () => {
    const header = sign({
      msgId: MSG_ID,
      timestamp: TIMESTAMP,
      body: BODY,
      secrets: [SECRET_A, SECRET_B],
    });
    expect(header).toBe(`${SIG_A} ${SIG_B}`);
  });

  it('changes when the body, the id or the timestamp changes', () => {
    const base = { msgId: MSG_ID, timestamp: TIMESTAMP, body: BODY, secrets: [SECRET_A] };
    expect(sign({ ...base, body: BODY.replace('49900', '99900') })).not.toBe(SIG_A);
    expect(sign({ ...base, msgId: `${MSG_ID}x` })).not.toBe(SIG_A);
    expect(sign({ ...base, timestamp: TIMESTAMP + 1 })).not.toBe(SIG_A);
  });

  it('throws on programmer errors instead of producing a useless signature', () => {
    const base = { msgId: MSG_ID, timestamp: TIMESTAMP, body: BODY };
    expect(() => sign({ ...base, secrets: [] })).toThrow();
    expect(() =>
      sign({ ...base, secrets: ['AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='] }),
    ).toThrow();
    expect(() => sign({ ...base, secrets: ['whsec_'] })).toThrow();
    expect(() => sign({ ...base, timestamp: 1.5, secrets: [SECRET_A] })).toThrow();
    expect(() => sign({ ...base, timestamp: -1, secrets: [SECRET_A] })).toThrow();
  });
});

describe('verify()', () => {
  /** A request exactly as HookRelay sent it, checked at the moment it was signed. */
  const valid = (overrides: Partial<VerifyInput> = {}): VerifyInput => ({
    secret: SECRET_A,
    msgId: MSG_ID,
    timestamp: String(TIMESTAMP),
    signature: SIG_A,
    body: BODY,
    nowSeconds: TIMESTAMP,
    ...overrides,
  });

  it('accepts a correctly signed request', () => {
    expect(verify(valid())).toEqual({ ok: true });
  });

  it('accepts the Standard Webhooks reference vector', () => {
    expect(
      verify({
        secret: REFERENCE.secret,
        msgId: REFERENCE.msgId,
        timestamp: String(REFERENCE.timestamp),
        signature: REFERENCE.signature,
        body: REFERENCE.body,
        nowSeconds: REFERENCE.timestamp + 10,
      }),
    ).toEqual({ ok: true });
  });

  it.each([
    ['the body (amount changed)', { body: BODY.replace('49900', '99900') }],
    ['the body (one extra space)', { body: BODY.replace(',', ', ') }],
    ['the webhook-id', { msgId: 'msg_someone-else' }],
    ['the timestamp (still inside the tolerance)', { timestamp: String(TIMESTAMP + 1) }],
  ])('rejects a request whose %s was tampered with', (_what, change) => {
    expect(verify(valid(change))).toEqual({ ok: false, reason: 'invalid_signature' });
  });

  it('rejects a signature made with another secret', () => {
    expect(verify(valid({ secret: SECRET_B }))).toEqual({ ok: false, reason: 'invalid_signature' });
  });

  it('accepts any matching entry when the header carries several (rotation overlap)', () => {
    const header = `${SIG_B} ${SIG_A}`;
    expect(verify(valid({ signature: header }))).toEqual({ ok: true });
    expect(verify(valid({ secret: SECRET_B, signature: header }))).toEqual({ ok: true });
  });

  it('ignores entries with an unknown version', () => {
    const v2 = SIG_A.replace(/^v1,/, 'v2,');
    expect(verify(valid({ signature: v2 }))).toEqual({ ok: false, reason: 'invalid_signature' });
    expect(verify(valid({ signature: `${v2} ${SIG_A}` }))).toEqual({ ok: true });
  });

  it.each([['v1,abc'], ['v1,'], ['v1'], ['garbage'], ['v1,!!!not-base64!!!']])(
    'returns invalid_signature (does not throw) for a malformed signature %p',
    (signature) => {
      expect(verify(valid({ signature }))).toEqual({ ok: false, reason: 'invalid_signature' });
    },
  );

  it.each([
    ['webhook-id', { msgId: undefined }],
    ['webhook-timestamp', { timestamp: undefined }],
    ['webhook-signature', { signature: undefined }],
    ['webhook-signature (empty)', { signature: '' }],
  ])('reports missing_headers when %s is missing', (_name, change) => {
    expect(verify(valid(change))).toEqual({ ok: false, reason: 'missing_headers' });
  });

  it.each([['abc'], ['1795000000.5'], ['-1795000000'], ['1.795e9'], [' 1795000000']])(
    'reports invalid_timestamp for %p',
    (timestamp) => {
      expect(verify(valid({ timestamp }))).toEqual({ ok: false, reason: 'invalid_timestamp' });
    },
  );

  describe('timestamp tolerance (replay protection)', () => {
    it('uses 5 minutes by default', () => {
      expect(WEBHOOK_TOLERANCE_SECONDS).toBe(300);
    });

    it('accepts exactly 5 minutes old and exactly 5 minutes ahead', () => {
      expect(verify(valid({ nowSeconds: TIMESTAMP + 300 }))).toEqual({ ok: true });
      expect(verify(valid({ nowSeconds: TIMESTAMP - 300 }))).toEqual({ ok: true });
    });

    it('rejects a request older than 5 minutes even with a valid signature', () => {
      expect(verify(valid({ nowSeconds: TIMESTAMP + 301 }))).toEqual({
        ok: false,
        reason: 'timestamp_too_old',
      });
    });

    it('rejects a timestamp more than 5 minutes in the future', () => {
      expect(verify(valid({ nowSeconds: TIMESTAMP - 301 }))).toEqual({
        ok: false,
        reason: 'timestamp_too_new',
      });
    });

    it('honours a custom tolerance', () => {
      expect(verify(valid({ nowSeconds: TIMESTAMP + 11, toleranceSeconds: 10 }))).toEqual({
        ok: false,
        reason: 'timestamp_too_old',
      });
    });
  });

  it('round-trips with sign()', () => {
    const now = 1_800_000_000;
    const body = JSON.stringify({ hello: 'नमस्ते', n: 1 });
    const signature = sign({ msgId: 'msg_x', timestamp: now, body, secrets: [SECRET_B] });
    expect(
      verify({
        secret: SECRET_B,
        msgId: 'msg_x',
        timestamp: String(now),
        signature,
        body,
        nowSeconds: now,
      }),
    ).toEqual({ ok: true });
  });
});
