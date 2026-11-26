import { fastify, type FastifyBaseLogger, type FastifyInstance } from 'fastify';

/**
 * M0 placeholder: only a health route.
 * M2 adds POST /hook/:name (signature verification, dedupe by webhook-id, failure modes)
 * and the HTML control page.
 */
export function buildReceiver(deps: { logger: FastifyBaseLogger }): FastifyInstance {
  const app = fastify({ loggerInstance: deps.logger });
  app.get('/healthz', async () => ({ status: 'ok' }));
  return app;
}
