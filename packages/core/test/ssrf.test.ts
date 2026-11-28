import { describe, expect, it } from '@jest/globals';
import type { LookupAddress } from 'node:dns';
import {
  checkEndpointTarget,
  createGuardedLookup,
  SSRF_BLOCKED_CODE,
  type Resolver,
} from '../src/ssrf';

/** A fake DNS: host -> addresses. Unknown hosts fail like NXDOMAIN. */
function fakeDns(table: Record<string, string[]>): Resolver {
  return async (hostname) => {
    const addresses = table[hostname];
    if (!addresses)
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
    return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
}

const resolve = fakeDns({
  'api.customer.com': ['93.184.216.34'],
  'dual.customer.com': ['93.184.216.34', '2606:4700::1'],
  'sneaky.customer.com': ['93.184.216.34', '10.0.0.7'], // one public, one private
  'internal.customer.com': ['169.254.169.254'],
  'v6-loop.customer.com': ['::1'],
});
const check = (url: string, devAllowHosts: string[] = []) =>
  checkEndpointTarget(url, { devAllowHosts, resolve });

describe('checkEndpointTarget', () => {
  it('allows a public https target', async () => {
    expect(await check('https://api.customer.com/hooks')).toEqual({ ok: true, allowlisted: false });
    expect(await check('https://dual.customer.com/hooks')).toEqual({
      ok: true,
      allowlisted: false,
    });
  });

  it.each([
    ['https://127.0.0.1/', 'loopback'],
    ['https://169.254.169.254/latest/meta-data/', 'metadata'],
    ['https://10.0.0.5/admin', 'private'],
    ['https://[::1]/', 'loopback'],
    ['https://[::ffff:127.0.0.1]/', 'IPv4-mapped'],
    // The URL parser turns these into 127.0.0.1 before we look: decimal, hex and short forms.
    ['https://2130706433/', 'loopback'],
    ['https://0x7f.0.0.1/', 'loopback'],
    ['https://127.1/', 'loopback'],
    ['https://internal.customer.com/', '169.254.169.254'],
    ['https://v6-loop.customer.com/', '::1'],
    ['https://sneaky.customer.com/', '10.0.0.7'], // ANY blocked address blocks the target
  ])('blocks %s', async (url, reason) => {
    const result = await check(url);
    expect(result).toMatchObject({ ok: false, kind: 'blocked' });
    if (!result.ok) expect(result.reason).toContain(reason);
  });

  it.each([
    ['http://api.customer.com/', 'https'],
    ['https://user:pass@api.customer.com/', 'username'],
    ['https://api.customer.com:8443/', 'port'],
  ])('applies the static URL rules first: %s', async (url, reason) => {
    const result = await check(url);
    expect(result).toMatchObject({ ok: false, kind: 'blocked' });
    if (!result.ok) expect(result.reason).toContain(reason);
  });

  it('reports a name that does not resolve separately (a DNS failure, not SSRF)', async () => {
    expect(await check('https://nope.invalid/')).toMatchObject({
      ok: false,
      kind: 'unresolvable',
      code: 'ENOTFOUND',
    });
  });

  it('dev-allowlisted hosts skip the IP check (the mock receiver on 127.0.0.1)', async () => {
    expect(await check('http://127.0.0.1:4000/hook/alpha', ['127.0.0.1'])).toEqual({
      ok: true,
      allowlisted: true,
    });
    expect(await check('http://localhost:4000/hook', ['localhost'])).toEqual({
      ok: true,
      allowlisted: true,
    });
    expect(await check('https://127.0.0.1/', ['localhost'])).toMatchObject({
      ok: false,
      kind: 'blocked',
    });
  });
});

describe('createGuardedLookup (connect time)', () => {
  type Result = {
    err: NodeJS.ErrnoException | null;
    address: string | LookupAddress[];
    family?: number;
  };
  const run = (lookup: ReturnType<typeof createGuardedLookup>, host: string, options = {}) =>
    new Promise<Result>((resolveResult) => {
      lookup(host, options, (err, address, family) => resolveResult({ err, address, family }));
    });

  it('returns the checked public address (single and all forms)', async () => {
    const lookup = createGuardedLookup({ devAllowHosts: [], resolve });
    expect(await run(lookup, 'api.customer.com')).toEqual({
      err: null,
      address: '93.184.216.34',
      family: 4,
    });
    expect((await run(lookup, 'dual.customer.com', { all: true })).address).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700::1', family: 6 },
    ]);
    expect((await run(lookup, 'dual.customer.com', { family: 6 })).address).toBe('2606:4700::1');
  });

  it('refuses a blocked address with ERR_SSRF_BLOCKED', async () => {
    const lookup = createGuardedLookup({ devAllowHosts: [], resolve });
    const result = await run(lookup, 'sneaky.customer.com');
    expect(result.err?.code).toBe(SSRF_BLOCKED_CODE);
  });

  it('DNS rebinding: public when we check, private when we connect -> blocked at connect', async () => {
    let calls = 0;
    const rebinding: Resolver = async () => {
      calls += 1;
      return [{ address: calls === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }];
    };
    // 1st answer (registration / pre-delivery check): looks fine.
    expect(
      await checkEndpointTarget('https://rebind.attacker.com/', {
        devAllowHosts: [],
        resolve: rebinding,
      }),
    ).toEqual({
      ok: true,
      allowlisted: false,
    });
    // 2nd answer (the socket's own lookup): 127.0.0.1 -> refused.
    const lookup = createGuardedLookup({ devAllowHosts: [], resolve: rebinding });
    expect((await run(lookup, 'rebind.attacker.com')).err?.code).toBe(SSRF_BLOCKED_CODE);
  });

  it('passes DNS errors through', async () => {
    const lookup = createGuardedLookup({ devAllowHosts: [], resolve });
    expect((await run(lookup, 'nope.invalid')).err?.code).toBe('ENOTFOUND');
  });
});
