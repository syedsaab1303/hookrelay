import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import type { Resolver } from '@hookrelay/core';
import type { Agent } from 'undici';
import { createDeliveryAgent, sendWebhook, type SendWebhookInput } from '../src/http-client';

/** Fake DNS for the agent's guarded lookup: made-up .test names point at the local test server. */
const fakeDns: Resolver = async (hostname) => {
  if (hostname.endsWith('.test')) return [{ address: '127.0.0.1', family: 4 }];
  throw Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
};

/**
 * Unit tests against a real HTTP server on 127.0.0.1 (no Docker). Each test sets `handler`.
 */
type Handler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => unknown;

describe('sendWebhook (undici delivery client)', () => {
  let server: Server;
  let base: string;
  let agent: Agent;
  let handler: Handler = (_req, res) => res.end();
  const hits: { path: string; headers: IncomingMessage['headers']; body: Buffer }[] = [];
  const timers: NodeJS.Timeout[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        hits.push({ path: req.url ?? '', headers: req.headers, body });
        handler(req, res, body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    agent = createDeliveryAgent({
      connectTimeoutMs: 2_000,
      ssrf: { devAllowHosts: ['127.0.0.1', 'allowed.test'], resolve: fakeDns },
    });
  });

  afterEach(() => {
    hits.length = 0;
  });

  afterAll(async () => {
    timers.forEach(clearTimeout);
    await agent.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const send = (overrides: Partial<SendWebhookInput> = {}) =>
    sendWebhook(agent, {
      url: `${base}/hook`,
      headers: { 'content-type': 'application/json', 'webhook-id': 'msg_1' },
      body: '{"type":"order.created","data":{"note":"chai ☕"}}',
      timeoutMs: 2_000,
      maxResponseBytes: 16_384,
      ...overrides,
    });

  it('2xx is a success; status, latency and a snippet are recorded', async () => {
    handler = (_req, res) =>
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    const result = await send();
    expect(result).toMatchObject({
      outcome: 'success',
      statusCode: 200,
      errorClass: null,
      responseSnippet: '{"ok":true}',
    });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('treats any 2xx (e.g. 204 without a body) as success', async () => {
    handler = (_req, res) => res.writeHead(204).end();
    expect(await send()).toMatchObject({
      outcome: 'success',
      statusCode: 204,
      responseSnippet: null,
    });
  });

  it('sends exactly the given body bytes and headers as a POST', async () => {
    handler = (_req, res) => res.end('ok');
    const body = '{"type":"order.created","data":{"note":"chai ☕"}}';
    await send({ body });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.body.equals(Buffer.from(body, 'utf8'))).toBe(true);
    expect(hits[0]?.headers['webhook-id']).toBe('msg_1');
    expect(hits[0]?.headers['content-length']).toBe(String(Buffer.byteLength(body)));
  });

  it('a non-2xx status is an http_error with the (sanitised) response snippet', async () => {
    handler = (_req, res) => res.writeHead(500).end('boom\u001b[31m\r\n');
    expect(await send()).toMatchObject({
      outcome: 'http_error',
      statusCode: 500,
      errorClass: null,
      responseSnippet: 'boom[31m\n',
    });
  });

  it('does NOT follow redirects: a 302 is a failed attempt and the target is never called', async () => {
    handler = (req, res) => {
      if (req.url === '/hook') res.writeHead(302, { location: `${base}/elsewhere` }).end();
      else res.end('should not be reached');
    };
    expect(await send()).toMatchObject({ outcome: 'http_error', statusCode: 302 });
    expect(hits.map((h) => h.path)).toEqual(['/hook']);
  });

  it('passes Retry-After through (used by retries in M3)', async () => {
    handler = (_req, res) => res.writeHead(429, { 'retry-after': '30' }).end();
    expect(await send()).toMatchObject({
      outcome: 'http_error',
      statusCode: 429,
      retryAfter: '30',
    });
  });

  it('a receiver slower than the timeout is a timeout, not a hang', async () => {
    handler = (_req, res) => {
      timers.push(setTimeout(() => res.end('late'), 1_500));
    };
    const started = Date.now();
    const result = await send({ timeoutMs: 300 });
    expect(result.outcome).toBe('timeout');
    expect(result.statusCode).toBeNull();
    expect(result.errorClass).toMatch(/timeout/);
    expect(Date.now() - started).toBeLessThan(1_400);
  });

  it('a refused connection is a network_error with the error code', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    expect(await send({ url: `http://127.0.0.1:${port}/hook` })).toMatchObject({
      outcome: 'network_error',
      statusCode: null,
      errorClass: 'ECONNREFUSED',
    });
  });

  it('reads at most maxResponseBytes and keeps at most 2 KB as the snippet', async () => {
    handler = (_req, res) => {
      res.writeHead(500);
      res.end('x'.repeat(1_000_000)); // 1 MB answer
    };
    const result = await send({ maxResponseBytes: 4_096 });
    expect(result.outcome).toBe('http_error');
    expect(Buffer.byteLength(result.responseSnippet ?? '', 'utf8')).toBe(2_048);
  });

  describe('SSRF guard at connect time (the socket uses our lookup)', () => {
    const port = () => new URL(base).port;

    it('the guarded lookup is really used: an allowlisted made-up name reaches the local server', async () => {
      handler = (_req, res) => res.end('ok');
      const result = await send({ url: `http://allowed.test:${port()}/hook` });
      expect(result).toMatchObject({ outcome: 'success', statusCode: 200 });
    });

    it('DNS rebinding: a name that now resolves to 127.0.0.1 is refused before connecting', async () => {
      handler = (_req, res) => res.end('should not be reached');
      const result = await send({ url: `http://rebind.test:${port()}/hook` });
      expect(result).toMatchObject({
        outcome: 'ssrf_blocked',
        statusCode: null,
        errorClass: 'ssrf_blocked',
      });
      expect(hits).toHaveLength(0);
    });

    it('a name that does not resolve is a network_error (ENOTFOUND), not SSRF', async () => {
      const result = await send({ url: 'http://no-such-host.example/hook' });
      expect(result).toMatchObject({ outcome: 'network_error', errorClass: 'ENOTFOUND' });
    });
  });
});
