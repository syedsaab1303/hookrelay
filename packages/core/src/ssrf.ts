import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { isIP } from 'node:net';
import { checkEndpointUrl } from './endpoint-url';
import { classifyIp } from './ip-classifier';

/**
 * SSRF guard (BUILD_SPEC 5.6), used twice:
 *   1. checkEndpointTarget(): when an endpoint is registered or changed (API) AND before every delivery
 *      (worker), because DNS answers can change after registration;
 *   2. createGuardedLookup(): plugged into the HTTP client, so the address the socket ACTUALLY connects
 *      to is checked too. That closes DNS rebinding: a name that resolves to a public IP when we check
 *      and to 127.0.0.1 a moment later, when we connect.
 * Hosts in the dev allowlist (SSRF_DEV_ALLOW_HOSTS, empty in production) skip the IP check.
 */

export type ResolvedAddress = { address: string; family: number };
/** Resolves a hostname to ALL its addresses. Injectable so tests need no real DNS. */
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const systemResolver: Resolver = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses);
    });
  });

export interface SsrfOptions {
  devAllowHosts: readonly string[];
  resolve?: Resolver;
}

export type TargetCheck =
  | { ok: true; allowlisted: boolean }
  | { ok: false; kind: 'blocked'; reason: string }
  | { ok: false; kind: 'unresolvable'; reason: string; code: string };

/** `[::1]` -> `::1`; host names lower-cased by URL already. */
function bareHost(url: URL): string {
  return url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
}

function isAllowlisted(hostname: string, devAllowHosts: readonly string[]): boolean {
  return devAllowHosts.some((host) => host.toLowerCase() === hostname.toLowerCase());
}

/**
 * Static URL rules (https, port, no userinfo, length) + resolve + "every address must be public".
 * If ANY resolved address is blocked, the target is blocked: a name with one public and one private
 * address could otherwise be steered to the private one.
 */
export async function checkEndpointTarget(
  rawUrl: string,
  options: SsrfOptions,
): Promise<TargetCheck> {
  const parsed = checkEndpointUrl(rawUrl, { devAllowHosts: options.devAllowHosts });
  if (!parsed.ok) return { ok: false, kind: 'blocked', reason: parsed.reason };

  const host = bareHost(parsed.url);
  if (
    isAllowlisted(host, options.devAllowHosts) ||
    isAllowlisted(parsed.url.hostname, options.devAllowHosts)
  ) {
    return { ok: true, allowlisted: true };
  }

  // An IP literal (the URL parser already turned 2130706433 or 0x7f.1 into 127.0.0.1).
  if (isIP(host) !== 0) {
    const verdict = classifyIp(host);
    return verdict.blocked
      ? { ok: false, kind: 'blocked', reason: `${host} is a ${verdict.reason} address` }
      : { ok: true, allowlisted: false };
  }

  let addresses: ResolvedAddress[];
  try {
    addresses = await (options.resolve ?? systemResolver)(host);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return {
      ok: false,
      kind: 'unresolvable',
      reason: `${host} could not be resolved`,
      code: typeof code === 'string' ? code : 'ENOTFOUND',
    };
  }
  if (addresses.length === 0) {
    return {
      ok: false,
      kind: 'unresolvable',
      reason: `${host} has no addresses`,
      code: 'ENOTFOUND',
    };
  }
  for (const { address } of addresses) {
    const verdict = classifyIp(address);
    if (verdict.blocked) {
      return {
        ok: false,
        kind: 'blocked',
        reason: `${host} resolves to ${address} (${verdict.reason})`,
      };
    }
  }
  return { ok: true, allowlisted: false };
}

/** The error the guarded lookup reports. The HTTP client turns it into the `ssrf_blocked` outcome. */
export const SSRF_BLOCKED_CODE = 'ERR_SSRF_BLOCKED';

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/**
 * A `lookup` for net/tls `connect` (undici passes it through): resolves the name, refuses if any
 * address is blocked, otherwise hands the socket exactly the addresses it checked.
 */
export function createGuardedLookup(options: SsrfOptions) {
  const resolve = options.resolve ?? systemResolver;
  return (hostname: string, lookupOptions: LookupOptions, callback: LookupCallback): void => {
    resolve(hostname).then(
      (all) => {
        const wanted =
          lookupOptions.family === 4 || lookupOptions.family === 6 ? lookupOptions.family : 0;
        const addresses = wanted === 0 ? all : all.filter((a) => a.family === wanted);
        if (!isAllowlisted(hostname, options.devAllowHosts)) {
          const bad = all.find((a) => classifyIp(a.address).blocked);
          if (bad) {
            const err: NodeJS.ErrnoException = new Error(
              `SSRF guard: ${hostname} resolved to blocked address ${bad.address}`,
            );
            err.code = SSRF_BLOCKED_CODE;
            callback(err, '');
            return;
          }
        }
        const first = addresses[0];
        if (!first) {
          const err: NodeJS.ErrnoException = new Error(`no address for ${hostname}`);
          err.code = 'ENOTFOUND';
          callback(err, '');
          return;
        }
        if (lookupOptions.all === true) callback(null, addresses);
        else callback(null, first.address, first.family);
      },
      (err: NodeJS.ErrnoException) => callback(err, ''),
    );
  };
}
