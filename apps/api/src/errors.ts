/**
 * An error that maps directly to an HTTP response with the standard error shape
 * `{ error: { code, message, request_id } }`. Throw it from hooks, handlers or services.
 */
export class HttpError extends Error {
  override readonly name = 'HttpError';

  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** 401: no key, malformed key, unknown key or revoked key. Same answer for all, on purpose. */
export const unauthorized = () => new HttpError(401, 'unauthorized', 'Missing or invalid API key');

/** 403: the key is valid but its role may not do this (in its own tenant). */
export const forbidden = () =>
  new HttpError(403, 'forbidden', "This API key's role does not allow this action");

/**
 * 404: does not exist, or belongs to another tenant. We never answer 403 for another tenant's
 * resource, because that would confirm the id exists.
 */
export const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);

export const badRequest = (code: string, message: string) => new HttpError(400, code, message);
