import {
  createGuardedLookup,
  sanitizeSnippet,
  SSRF_BLOCKED_CODE,
  type SsrfOptions,
} from '@hookrelay/core';
import { Agent, request, type Dispatcher } from 'undici';

/**
 * The HTTP call to a customer's endpoint (BUILD_SPEC 5.4 / 5.6), with undici:
 * - redirects are NOT followed: undici only follows them when a redirect interceptor is added, and we
 *   never add one. A 3xx is a failed attempt (a redirect could point at an internal address);
 * - connect timeout (agent) + one total timeout per attempt (from the endpoint's timeout_ms);
 * - at most `maxResponseBytes` of the response body are read, then the download is stopped;
 * - at most 2 KB of it, without control characters, is kept as the attempt's response snippet.
 *
 * - SSRF: the agent's `connect.lookup` is the guarded lookup, so the address the socket really connects
 *   to is checked (DNS rebinding). A refused address is the outcome `ssrf_blocked`.
 *
 * It never throws for network problems: every outcome becomes an HttpAttemptResult.
 */

export type HttpOutcome = 'success' | 'http_error' | 'timeout' | 'network_error' | 'ssrf_blocked';

export interface HttpAttemptResult {
  outcome: HttpOutcome;
  /** Null when no response arrived (timeout before headers, connection refused, DNS failure...). */
  statusCode: number | null;
  latencyMs: number;
  /** Why it failed without a status code, e.g. `ECONNREFUSED`, `ENOTFOUND`, `request_timeout`. */
  errorClass: string | null;
  responseSnippet: string | null;
  /** Raw `Retry-After` header of a 429/503 (used by retries in M3). */
  retryAfter: string | null;
}

export interface DeliveryAgentOptions {
  connectTimeoutMs: number;
  /** SSRF policy for the connect-time lookup (dev allowlist, injectable resolver for tests). */
  ssrf: SsrfOptions;
}

/** One agent per worker process: it pools connections per origin. */
export function createDeliveryAgent(options: DeliveryAgentOptions): Agent {
  return new Agent({
    // net/tls connect use this lookup instead of plain DNS: every address is checked before connecting.
    connect: { timeout: options.connectTimeoutMs, lookup: createGuardedLookup(options.ssrf) },
    keepAliveTimeout: 4_000,
  });
}

export interface SendWebhookInput {
  url: string;
  headers: Record<string, string>;
  /** The serialised body: the same string that was signed. */
  body: string;
  timeoutMs: number;
  maxResponseBytes: number;
}

export async function sendWebhook(
  agent: Dispatcher,
  input: SendWebhookInput,
): Promise<HttpAttemptResult> {
  const started = performance.now();
  const signal = AbortSignal.timeout(input.timeoutMs);
  const latency = () => Math.round(performance.now() - started);

  let response: Dispatcher.ResponseData;
  try {
    response = await request(input.url, {
      method: 'POST',
      headers: input.headers,
      body: Buffer.from(input.body, 'utf8'),
      dispatcher: agent,
      signal,
      headersTimeout: input.timeoutMs,
      bodyTimeout: input.timeoutMs,
    });
  } catch (err) {
    return {
      ...classifyError(err, signal),
      statusCode: null,
      latencyMs: latency(),
      responseSnippet: null,
      retryAfter: null,
    };
  }

  const statusCode = response.statusCode;
  const raw = await readCapped(response.body, input.maxResponseBytes);
  const success = statusCode >= 200 && statusCode < 300;
  return {
    outcome: success ? 'success' : 'http_error',
    statusCode,
    latencyMs: latency(),
    errorClass: null,
    responseSnippet: raw.length > 0 ? sanitizeSnippet(raw.toString('utf8')) : null,
    retryAfter: firstHeader(response.headers['retry-after']),
  };
}

/**
 * Reads at most `max` bytes, then stops. If the body fails or times out after the status code arrived,
 * we keep what we have: the status code is the receiver's answer.
 */
async function readCapped(body: Dispatcher.ResponseData['body'], max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      const buf = chunk as Buffer;
      chunks.push(buf);
      size += buf.length;
      if (size >= max) break; // leaving the loop early destroys the stream: no more downloading
    }
  } catch {
    // body error or timeout after the headers: fall through with the bytes we have
  } finally {
    if (!body.destroyed) body.destroy();
  }
  return Buffer.concat(chunks).subarray(0, max);
}

function classifyError(
  err: unknown,
  signal: AbortSignal,
): { outcome: 'timeout' | 'network_error' | 'ssrf_blocked'; errorClass: string } {
  const code = errorCode(err);
  if (code === SSRF_BLOCKED_CODE) return { outcome: 'ssrf_blocked', errorClass: 'ssrf_blocked' };
  if (code === 'UND_ERR_CONNECT_TIMEOUT')
    return { outcome: 'timeout', errorClass: 'connect_timeout' };
  if (code === 'UND_ERR_HEADERS_TIMEOUT')
    return { outcome: 'timeout', errorClass: 'headers_timeout' };
  if (code === 'UND_ERR_BODY_TIMEOUT') return { outcome: 'timeout', errorClass: 'body_timeout' };
  if (signal.aborted) return { outcome: 'timeout', errorClass: 'request_timeout' };
  return {
    outcome: 'network_error',
    errorClass: code ?? (err instanceof Error ? err.name : 'unknown_error'),
  };
}

/** undici and Node errors carry a `code`; undici's generic socket error wraps the useful one in `cause`. */
function errorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const own = stringField(err, 'code');
  const cause = (err as { cause?: unknown }).cause;
  const causeCode =
    typeof cause === 'object' && cause !== null ? stringField(cause, 'code') : undefined;
  if (own === 'UND_ERR_SOCKET' && causeCode !== undefined) return causeCode;
  return own ?? causeCode;
}

function stringField(obj: object, key: string): string | undefined {
  const value = (obj as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

function firstHeader(value: string | string[] | undefined): string | null {
  if (value === undefined) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}
