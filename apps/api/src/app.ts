import { randomUUID } from 'node:crypto';
import {
  fastify,
  LogController,
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyInstance,
} from 'fastify';
import type { ReadinessCheck } from './readiness';
import { registerHealthRoutes } from './routes/health';

export interface AppDeps {
  /** Our pino logger (from @hookrelay/core) fits this type; Fastify adds request_id to each line. */
  logger: FastifyBaseLogger;
  readinessChecks: readonly ReadinessCheck[];
  readinessTimeoutMs: number;
}

/** The one error shape every endpoint returns. */
export interface ErrorBody {
  error: { code: string; message: string; request_id: string };
}

/** Accept a caller's x-request-id only if it is short and plain, so it is safe to log and echo. */
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Builds the Fastify app without starting it. Tests call this and use `app.inject()`;
 * `index.ts` wires real dependencies and calls `listen()`.
 */
export function buildApp(deps: AppDeps): FastifyInstance {
  const app = fastify({
    loggerInstance: deps.logger,
    logController: new LogController({ requestIdLogLabel: 'request_id' }),
    // We pick the id ourselves in genReqId (below) instead of trusting the header blindly.
    requestIdHeader: false,
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && SAFE_REQUEST_ID.test(incoming)
        ? incoming
        : randomUUID();
    },
  });

  // Echo the request id so a caller can quote it when reporting a problem.
  app.addHook('onRequest', async (request, reply) => {
    void reply.header('x-request-id', request.id);
  });

  app.setNotFoundHandler(async (request, reply) => {
    const body: ErrorBody = {
      error: { code: 'not_found', message: 'Route not found', request_id: request.id },
    };
    return reply.code(404).send(body);
  });

  app.setErrorHandler<FastifyError>(async (err, request, reply) => {
    const status =
      typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : 500;

    if (status >= 500) {
      request.log.error({ err }, 'request failed');
    }

    // 5xx messages are generic on purpose: internal details stay in the logs.
    const body: ErrorBody = {
      error: {
        code: err.validation
          ? 'validation_error'
          : status >= 500
            ? 'internal_error'
            : 'bad_request',
        message: status >= 500 ? 'Internal server error' : err.message,
        request_id: request.id,
      },
    };
    return reply.code(status).send(body);
  });

  registerHealthRoutes(app, {
    readinessChecks: deps.readinessChecks,
    readinessTimeoutMs: deps.readinessTimeoutMs,
  });

  return app;
}
