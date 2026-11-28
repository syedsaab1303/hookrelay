import { describe, expect, it } from '@jest/globals';
import { checkEndpointUrl } from '../src/endpoint-url';

const prod = { devAllowHosts: [] };
const dev = { devAllowHosts: ['127.0.0.1', 'mock-receiver'] };

describe('checkEndpointUrl', () => {
  it.each([
    'https://example.com/webhooks',
    'https://example.com:443/hooks?team=a',
    'https://EXAMPLE.com/x',
    'https://hooks.example.co.uk:80/x',
  ])('accepts %p', (url) => {
    expect(checkEndpointUrl(url, prod)).toMatchObject({ ok: true });
  });

  it('normalises the URL (lower-case host)', () => {
    const result = checkEndpointUrl('https://EXAMPLE.com/Path', prod);
    expect(result.ok && result.url.href).toBe('https://example.com/Path');
  });

  it.each([
    ['plain http', 'http://example.com/x', 'https'],
    ['another scheme', 'ftp://example.com/x', 'https'],
    ['a username', 'https://user@example.com/x', 'username'],
    ['user and password', 'https://user:pass@example.com/x', 'username'],
    ['a non-standard port', 'https://example.com:8443/x', 'port'],
    ['not a URL', 'example.com/webhooks', 'valid'],
    ['too long', `https://example.com/${'a'.repeat(2048)}`, 'longer'],
  ])('rejects %s', (_label, url, reason) => {
    const result = checkEndpointUrl(url, prod);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain(reason);
  });

  describe('dev allowlist', () => {
    it('lets allowlisted hosts use http and any port', () => {
      expect(checkEndpointUrl('http://127.0.0.1:4000/hook/a', dev).ok).toBe(true);
      expect(checkEndpointUrl('http://mock-receiver:4000/hook/a', dev).ok).toBe(true);
    });

    it('does not open http to other hosts', () => {
      expect(checkEndpointUrl('http://example.com/x', dev).ok).toBe(false);
    });

    it('still rejects credentials in the URL', () => {
      expect(checkEndpointUrl('http://u:p@127.0.0.1:4000/x', dev).ok).toBe(false);
    });

    it('is empty by default: http://127.0.0.1 is rejected in production', () => {
      expect(checkEndpointUrl('http://127.0.0.1:4000/hook/a', prod).ok).toBe(false);
    });
  });
});
