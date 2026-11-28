/**
 * Static checks on a customer's endpoint URL (BUILD_SPEC 5.6), run when an endpoint is created or
 * changed. The receiver URL is attacker-controlled input, so the rules are strict:
 * - https only; plain http only for hosts in the dev allowlist (SSRF_DEV_ALLOW_HOSTS, empty in prod)
 * - no username/password in the URL
 * - at most 2048 characters
 * - port 443 or 80 (dev-allowlisted hosts may use any port, e.g. the mock receiver on 4000)
 *
 * Not here yet: resolving the hostname and rejecting private/loopback/metadata IPs, checked again on
 * every delivery because DNS can change. That is the SSRF guard in M4.
 */
export const MAX_ENDPOINT_URL_LENGTH = 2048;
const ALLOWED_PORTS = new Set([80, 443]);

export type UrlCheckResult = { ok: true; url: URL } | { ok: false; reason: string };

export function checkEndpointUrl(
  raw: string,
  options: { devAllowHosts: readonly string[] },
): UrlCheckResult {
  if (raw.length > MAX_ENDPOINT_URL_LENGTH) {
    return { ok: false, reason: `URL is longer than ${MAX_ENDPOINT_URL_LENGTH} characters` };
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'not a valid absolute URL' };
  }

  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: 'URL must not contain a username or password' };
  }

  const devHost = options.devAllowHosts.some((host) => host.toLowerCase() === url.hostname);
  const scheme = url.protocol;
  if (scheme !== 'https:' && !(scheme === 'http:' && devHost)) {
    return { ok: false, reason: 'URL must use https' };
  }

  if (!devHost) {
    const port = url.port === '' ? (scheme === 'https:' ? 443 : 80) : Number(url.port);
    if (!ALLOWED_PORTS.has(port)) {
      return { ok: false, reason: 'URL port must be 443 or 80' };
    }
  }

  return { ok: true, url };
}
