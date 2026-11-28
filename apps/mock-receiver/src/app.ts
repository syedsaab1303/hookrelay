import { verify } from '@hookrelay/core';
import { fastify, type FastifyBaseLogger, type FastifyInstance, type FastifyReply } from 'fastify';
import { z } from 'zod';
import { CONTROL_PAGE_HTML } from './control-page';
import { modeSchema, planResponse } from './modes';
import { rememberId, ReceiverStore, type HookState, type Verification } from './store';

/**
 * Mock receiver (BUILD_SPEC 8.3): plays a customer's webhook endpoint, and is the reference for how a
 * receiver should handle HookRelay webhooks:
 *   1. verify the signature over the RAW body, with timestamp tolerance (reject with 400 if wrong);
 *   2. dedupe by `webhook-id`: an id that was already processed is acknowledged (200) and ignored;
 *   3. answer according to the hook's mode (ok, latency, failures, timeout, ...).
 *
 * Control API (unauthenticated test tool: it listens on 127.0.0.1 only):
 *   GET    /control/hooks                 hooks with mode, has_secret, counters
 *   PUT    /control/hooks/:name           {mode?, secret?}  (secret null = forget it)
 *   GET    /control/requests?name=&limit= last 200 requests, newest first
 *   DELETE /control                       forget everything
 *   GET    /                              HTML control page
 */

export interface ReceiverDeps {
  logger: FastifyBaseLogger;
  /** Clock in milliseconds (signature timestamp checks). Injectable for tests. */
  now?: () => number;
  /** For the `flaky` mode. Injectable for tests. */
  random?: () => number;
}

const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const hookParamsSchema = z.object({ name: z.string().regex(NAME_PATTERN) });
const configureBodySchema = z.strictObject({
  mode: modeSchema.optional(),
  secret: z
    .string()
    .regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/, 'must look like whsec_<base64>')
    .nullable()
    .optional(),
});
const requestsQuerySchema = z.object({
  name: z.string().regex(NAME_PATTERN).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

/** In `timeout` mode we hold the request at most this long (the sender gives up much earlier). */
const MAX_HOLD_MS = 10 * 60_000;

export function buildReceiver(deps: ReceiverDeps): FastifyInstance {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const store = new ReceiverStore();
  // Aborted when the server shuts down, so held / delayed requests do not keep it alive.
  const closing = new AbortController();

  const app = fastify({ loggerInstance: deps.logger, forceCloseConnections: true });
  app.addHook('preClose', async () => {
    closing.abort();
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/', async (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(CONTROL_PAGE_HTML),
  );

  app.get('/control/hooks', async () => ({ hooks: store.listHooks().map(publicHook) }));

  app.put('/control/hooks/:name', async (request, reply) => {
    const params = hookParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'invalid hook name' });
    const body = configureBodySchema.safeParse(request.body ?? {});
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid body', issues: z.flattenError(body.error) });
    }
    return publicHook(store.configure(params.data.name, body.data));
  });

  app.get('/control/requests', async (request, reply) => {
    const query = requestsQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid query' });
    return { requests: store.requests(query.data) };
  });

  app.delete('/control', async (_request, reply) => {
    store.reset();
    return reply.code(204).send();
  });

  // The hook gets its own plugin scope with a "keep it as a string" body parser: the signature covers
  // the exact bytes that were sent, so we must verify those, not a re-serialised JSON object.
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'string' }, (_request, body, done) => {
      done(null, body);
    });

    scope.post('/hook/:name', async (request, reply) => {
      const params = hookParamsSchema.safeParse(request.params);
      if (!params.success) return reply.code(404).send({ error: 'unknown hook' });
      const raw = typeof request.body === 'string' ? request.body : '';
      const hook = store.hook(params.data.name);
      hook.received += 1;

      const header = (key: string) => {
        const value = request.headers[key];
        return typeof value === 'string' ? value : undefined;
      };
      const webhookId = header('webhook-id') ?? null;
      const verification = checkSignature(hook, {
        msgId: header('webhook-id'),
        timestamp: header('webhook-timestamp'),
        signature: header('webhook-signature'),
        body: raw,
        nowSeconds: Math.floor(now() / 1000),
      });
      const seenBefore = webhookId !== null && hook.seen.has(webhookId);
      const alreadyProcessed = webhookId !== null && hook.processed.has(webhookId);
      if (webhookId !== null) rememberId(hook.seen, webhookId);

      const record = store.record({
        received_at: new Date(now()).toISOString(),
        name: hook.name,
        webhook_id: webhookId,
        webhook_timestamp: header('webhook-timestamp') ?? null,
        attempt: header('x-hookrelay-attempt') ?? null,
        delivery_id: header('x-hookrelay-delivery-id') ?? null,
        event_type: eventType(raw),
        verification,
        seen_before: seenBefore,
        deduplicated: false,
        mode: hook.mode.type,
        response_status: null,
        sender_gone: false,
        body_bytes: Buffer.byteLength(raw, 'utf8'),
        body_preview: raw.slice(0, 300),
      });

      const finish = (status: number, headers: Record<string, string>, body: unknown) => {
        record.response_status = status;
        // Processed = we did the work and said so. Only now is a repeat of this id a duplicate.
        if (status >= 200 && status < 300 && webhookId !== null)
          rememberId(hook.processed, webhookId);
        if (senderGone(reply)) {
          // We finished the work but the sender already gave up: it will send again, and we will dedupe.
          record.sender_gone = true;
          reply.hijack();
          return reply;
        }
        return reply.code(status).headers(headers).send(body);
      };

      // 1. A real receiver rejects what it cannot verify.
      if (verification !== 'ok' && verification !== 'no_secret') {
        return finish(400, {}, { error: 'invalid signature', reason: verification });
      }
      // 2. Dedupe: acknowledge, do nothing again.
      if (alreadyProcessed) {
        record.deduplicated = true;
        return finish(200, {}, { ok: true, duplicate: true });
      }
      // 3. Mode.
      const plan = planResponse(hook.mode, hook.served, random);
      hook.served += 1;
      if (plan.kind === 'hold') {
        await waitUntilSenderGone(reply, closing.signal, MAX_HOLD_MS);
        record.sender_gone = true;
        reply.hijack();
        reply.raw.destroy();
        return reply;
      }
      if (plan.delayMs > 0 && !(await sleep(plan.delayMs, closing.signal))) {
        return finish(503, {}, { error: 'receiver shutting down' });
      }
      return finish(plan.status, plan.headers, plan.body);
    });
  });

  return app;
}

function checkSignature(
  hook: HookState,
  input: {
    msgId: string | undefined;
    timestamp: string | undefined;
    signature: string | undefined;
    body: string;
    nowSeconds: number;
  },
): Verification {
  if (hook.secret === null) return 'no_secret';
  const result = verify({ secret: hook.secret, ...input });
  return result.ok ? 'ok' : result.reason;
}

/** What the control API shows about a hook. Never the secret itself. */
function publicHook(hook: HookState) {
  return {
    name: hook.name,
    mode: hook.mode,
    has_secret: hook.secret !== null,
    received: hook.received,
    processed: hook.processed.size,
  };
}

function eventType(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && 'type' in parsed) {
      const type = parsed.type;
      return typeof type === 'string' ? type.slice(0, 100) : null;
    }
  } catch {
    // not JSON: no event type to show
  }
  return null;
}

function senderGone(reply: FastifyReply): boolean {
  return reply.raw.destroyed || reply.request.raw.socket?.destroyed === true;
}

/** Resolves when the sender closes the connection, the server shuts down, or `maxMs` passes. */
function waitUntilSenderGone(
  reply: FastifyReply,
  signal: AbortSignal,
  maxMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    if (senderGone(reply) || signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      reply.raw.off('close', done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, maxMs);
    reply.raw.once('close', done);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** True if the full time passed, false if the server started shutting down first. */
function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
