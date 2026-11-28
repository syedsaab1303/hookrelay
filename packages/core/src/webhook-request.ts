import { sign, type SignInput } from './signing';

/**
 * What a customer's endpoint receives for one delivery attempt (BUILD_SPEC 5.5): the JSON body and
 * the headers, including the Standard Webhooks signature headers.
 */

export const WEBHOOK_USER_AGENT = 'HookRelay/1.0';

/**
 * The `webhook-id`. It is derived from the event, so it is the same on every retry and replay of that
 * event: receivers store the ids they have processed and ignore repeats (at-least-once delivery).
 */
export function webhookMessageId(eventId: string): string {
  return `msg_${eventId}`;
}

export interface WebhookBodyInput {
  type: string;
  /** When the event was accepted. Part of the body, so it is identical on every attempt. */
  createdAt: Date;
  payload: unknown;
}

/**
 * The body customers receive: `{type, timestamp, data}`, the payload shape the Standard Webhooks spec
 * recommends. Serialise it ONCE per attempt and pass the same string to the signer and the HTTP client:
 * the signature covers these exact bytes.
 */
export function serializeWebhookBody(input: WebhookBodyInput): string {
  return JSON.stringify({
    type: input.type,
    timestamp: input.createdAt.toISOString(),
    data: input.payload,
  });
}

export interface WebhookHeadersInput {
  eventId: string;
  deliveryId: string;
  /** Lifetime attempt number of this delivery (1 for the first attempt). */
  attemptNo: number;
  /** The serialised body (from serializeWebhookBody). */
  body: string;
  /** Decrypted active signing secrets of the endpoint. */
  secrets: readonly string[];
  /** Unix seconds for `webhook-timestamp`: the time of THIS attempt, not of the event. */
  nowSeconds: number;
}

export type Signer = (input: SignInput) => string;

/** Builds the request headers. `signer` is injectable so header tests do not depend on sign(). */
export function buildWebhookHeaders(
  input: WebhookHeadersInput,
  signer: Signer = sign,
): Record<string, string> {
  const msgId = webhookMessageId(input.eventId);
  return {
    'content-type': 'application/json',
    'user-agent': WEBHOOK_USER_AGENT,
    'webhook-id': msgId,
    'webhook-timestamp': String(input.nowSeconds),
    'webhook-signature': signer({
      msgId,
      timestamp: input.nowSeconds,
      body: input.body,
      secrets: input.secrets,
    }),
    'x-hookrelay-delivery-id': input.deliveryId,
    'x-hookrelay-attempt': String(input.attemptNo),
  };
}
