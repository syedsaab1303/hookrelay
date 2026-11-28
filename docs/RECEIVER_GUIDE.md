# Receiving HookRelay webhooks

How a customer's server should handle the webhooks HookRelay sends. The mock receiver
(`apps/mock-receiver`) is the reference implementation of everything below.

## What you receive

Every attempt is an HTTP `POST` with a JSON body and these headers
([Standard Webhooks](https://www.standardwebhooks.com/) format):

| Header                    | Example                                           | Meaning                                           |
| ------------------------- | ------------------------------------------------- | ------------------------------------------------- |
| `webhook-id`              | `msg_0b6f2d0e-5d43-4c1e-9a55-3f1f6c2b7a10`        | the event; **the same on every retry and replay** |
| `webhook-timestamp`       | `1795000000`                                      | Unix seconds when this attempt was sent           |
| `webhook-signature`       | `v1,PhjS0/7GUYWdWoKIUeFB41Yvtrq7E7Vrr60eXkGlxpg=` | one or more space-separated signatures            |
| `x-hookrelay-delivery-id` | `6a1c4a64-...`                                    | this delivery (one per event and endpoint)        |
| `x-hookrelay-attempt`     | `2`                                               | attempt number                                    |

Body:

```json
{
  "type": "order.created",
  "timestamp": "2026-11-28T10:00:00.123Z",
  "data": { "...": "your payload" }
}
```

## 1. Verify the signature (always)

1. Read the **raw** request body as a string. Do not parse and re-serialise it first: the signature
   covers the exact bytes.
2. Reject if `webhook-timestamp` is more than **5 minutes** away from your clock (replay protection).
3. Take your endpoint's signing secret (`whsec_<base64>`), base64-decode the part after `whsec_`:
   that is the HMAC key.
4. Compute `base64(HMAC-SHA256(key, "<webhook-id>.<webhook-timestamp>.<raw body>"))`.
5. `webhook-signature` may hold several entries (during a secret rotation). Accept the request if any
   `v1,<signature>` entry equals your value, compared in **constant time**. Otherwise answer `400`.

Node.js (call it with the raw body string, before any JSON parsing):

```js
const { createHmac, timingSafeEqual } = require('node:crypto');

function verifyHookRelay(secret, headers, rawBody, nowSeconds = Math.floor(Date.now() / 1000)) {
  const id = headers['webhook-id'];
  const ts = headers['webhook-timestamp'];
  const signatures = headers['webhook-signature'];
  if (!id || !ts || !signatures || !/^\d+$/.test(ts)) return false;
  if (Math.abs(nowSeconds - Number(ts)) > 300) return false; // older or newer than 5 minutes
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest();
  return signatures.split(' ').some((entry) => {
    const [version, signature] = entry.split(',');
    const received = Buffer.from(signature ?? '', 'base64');
    return (
      version === 'v1' && received.length === expected.length && timingSafeEqual(received, expected)
    );
  });
}
```

Command line, to check one request by hand (Git Bash, Linux or macOS):

```bash
SECRET='whsec_...'  ID='msg_...'  TS='1795000000'  BODY='{"type":"order.created",...}'
key=$(printf '%s' "${SECRET#whsec_}" | base64 -d | xxd -p -c 256)
printf '%s' "$ID.$TS.$BODY" | openssl dgst -sha256 -mac HMAC -macopt hexkey:$key -binary | base64
# compare with the part after "v1," in webhook-signature
```

Both were checked against the known-answer vectors in `packages/core/test/signing.test.ts`. The mock
receiver (`apps/mock-receiver/src/app.ts`) does the same with `verify()` from `packages/core`.

## 2. Dedupe by `webhook-id` (always)

Delivery is **at-least-once**: you may get the same event more than once, for example when HookRelay
sent it, your server processed it, but the `200` never made it back (a timeout, a crashed worker).
Store the `webhook-id`s you have processed (with a unique index) and answer `200` without doing the
work again when an id repeats. Mark an id as processed only after you succeeded: a retry after an
error must still be processed.

## 3. Answer fast with a 2xx

- Any `2xx` means "received". Everything else, including redirects (`3xx`, never followed), `4xx`,
  `5xx` and timeouts, is a failed attempt that will be retried.
- Do slow work asynchronously: store the event, answer `200`, process it in the background. The
  default timeout is 10 s (configurable per endpoint, max 30 s).
- `429` or `503` with `Retry-After` slows retries down (from M3).

## Retries

A failed attempt (anything but 2xx, or a timeout) is retried with exponential backoff and equal
jitter: retry `n` waits between half of and the full `min(1 h, 5 s x 2^(n-1))`. With the defaults
(8 attempts per round):

| Retry | Waits between |
| ----- | ------------- |
| 1     | 2.5 s - 5 s   |
| 2     | 5 s - 10 s    |
| 3     | 10 s - 20 s   |
| 4     | 20 s - 40 s   |
| 5     | 40 s - 80 s   |
| 6     | 80 s - 160 s  |
| 7     | 160 s - 320 s |

- A `429` or `503` with `Retry-After` makes us wait at least that long (never more than 1 h).
- After the 8th failed attempt the delivery is `dead`. An operator can replay it; a replay sends the
  **same** `webhook-id` again (dedupe covers it).
- If your endpoint keeps failing, its circuit breaker opens: we stop calling it for 30 s (then 60 s,
  120 s ... up to 10 min), then send one probe. Deliveries wait meanwhile; they do not use attempts.
- We respect your endpoint's rate limit (default 10 requests per second, bursts of 20).

## Secret rotation

After a rotation, `webhook-signature` carries two entries (old and new secret) until the old one
expires (24 h by default). Accept either while you switch.

## Ordering

HookRelay does **not** guarantee order between events: retries and parallel workers reorder them. Use
the body's `timestamp` or your own version numbers if order matters to you.
