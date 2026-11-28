import type { ErrorBody } from './types';

/**
 * The ONE place the dashboard talks to the API. Every request is same-origin (`/v1/...`, proxied by
 * Vite in dev and nginx in compose), carries the API key as a Bearer header, and turns the API's error
 * shape `{error: {code, message, request_id}}` into an ApiError.
 */

const KEY_STORAGE = 'hookrelay.apiKey';

/**
 * The key lives in sessionStorage: it survives a reload but not closing the tab. Any script running
 * on this page could read it (XSS), which is the documented trade-off of API-key login (ADR-044);
 * a real product would use server sessions or OIDC with HttpOnly cookies.
 */
function readStoredKey(): string | null {
  try {
    return sessionStorage.getItem(KEY_STORAGE);
  } catch {
    return null; // storage blocked: the session simply lives in memory
  }
}

let currentKey: string | null = readStoredKey();

export function getApiKey(): string | null {
  return currentKey;
}

export function setApiKey(key: string | null): void {
  currentKey = key;
  try {
    if (key === null) sessionStorage.removeItem(KEY_STORAGE);
    else sessionStorage.setItem(KEY_STORAGE, key);
  } catch {
    // storage blocked: keep the in-memory copy only
  }
}

export class ApiError extends Error {
  override readonly name = 'ApiError';

  constructor(
    /** HTTP status, or 0 when the API could not be reached at all. */
    readonly status: number,
    readonly code: string,
    message: string,
    /** Quote this when reporting a problem: it is in the API's logs. */
    readonly requestId: string | null,
  ) {
    super(message);
  }
}

let unauthorizedHandler: () => void = () => {};

/** Called when the API answers 401 to the session's key (revoked or wrong): the app signs out. */
export function onUnauthorized(handler: () => void): void {
  unauthorizedHandler = handler;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Sent as JSON. Leave it out for actions without a body (resume, test, single replay). */
  body?: unknown;
  headers?: Record<string, string>;
  /** Use this key instead of the session's (login uses it to check a key before keeping it). */
  key?: string;
}

function isErrorBody(value: unknown): value is ErrorBody {
  return (
    typeof value === 'object' &&
    value !== null &&
    'error' in value &&
    typeof value.error === 'object'
  );
}

export async function apiFetch<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const key = options.key ?? currentKey;
  const headers: Record<string, string> = { accept: 'application/json', ...options.headers };
  if (key) headers['authorization'] = `Bearer ${key}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  let res: Response;
  try {
    res = await fetch(path, { method: options.method ?? 'GET', headers, body });
  } catch {
    throw new ApiError(
      0,
      'network_error',
      'Could not reach the HookRelay API. Is it running?',
      null,
    );
  }

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // not JSON (for example a proxy error page): keep null
    }
  }

  if (!res.ok) {
    const error = isErrorBody(data) ? data.error : null;
    if (res.status === 401 && options.key === undefined) unauthorizedHandler();
    throw new ApiError(
      res.status,
      error?.code ?? `http_${res.status}`,
      error?.message ?? `Request failed (HTTP ${res.status})`,
      error?.request_id ?? res.headers.get('x-request-id'),
    );
  }
  // The API parses every response through the shared zod schema before sending it, and these types
  // are inferred from the same schemas, so the cast holds unless client and server are out of sync.
  return data as T;
}

/** `?a=1&b=x` from the defined values only. */
export function qs(params: Record<string, string | number | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(name, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}
