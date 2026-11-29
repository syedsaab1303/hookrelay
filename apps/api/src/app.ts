import { randomUUID } from 'node:crypto';
import type { ApiMetrics, ErrorBody, Logger, Pool, Redis } from '@hookrelay/core';
import {
  fastify,
  LogController,
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyInstance,
} from 'fastify';
import { AgentService, type AgentServiceOptions } from './agent/runner';
import { installAuth } from './auth';
import { HttpError } from './errors';
import type { ReadinessCheck } from './readiness';
import { registerAgentRoutes } from './routes/agent';
import { registerApiKeyRoutes } from './routes/api-keys';
import { registerDashboardRoutes } from './routes/dashboard';
import { registerDeliveryRoutes } from './routes/deliveries';
import { registerEndpointRoutes } from './routes/endpoints';
import { registerEventRoutes } from './routes/events';
import { registerHealthRoutes } from './routes/health';
import { registerMeRoutes } from './routes/me';
import type { EndpointSecurity } from './services/endpoints';
import { installZod } from './zod';

export interface AppDeps {
  /** Our pino logger (from @hookrelay/core) fits this type; Fastify adds request_id to each line. */
  logger: FastifyBaseLogger;
  /** Used by auth and routes. The pool connects lazily, so tests that never query need no database. */
  pool: Pool;
  /** Encryption key for signing secrets, and the dev-only http allowlist for endpoint URLs. */
  endpointSecurity: EndpointSecurity;
  /** Read-only use: circuit-breaker state for endpoint responses. Failures degrade to 'unknown'. */
  redis: Redis;
  readinessChecks: readonly ReadinessCheck[];
  readinessTimeoutMs: number;
  /** AI debugging agent. Default: no LLM configured (agent endpoints answer 503). */
  agent?: AgentServiceOptions;
  /** Prometheus metrics (BUILD_SPEC 9). Optional: tests that do not look at them leave it out. */
  metrics?: ApiMetrics;
}

/** BUILD_SPEC 7.1 defaults; the API process reads them from AGENT_* env variables. */
export const DEFAULT_AGENT_OPTIONS: AgentServiceOptions = {
  llm: null,
  limits: {
    maxSteps: 8,
    wallTimeMs: 60_000,
    tokenBudget: 150_000,
    maxProviderRetries: 2,
    maxTokensPerTurn: 8_192,
  },
  runsPerHour: 10,
};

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

  installZod(app);

  // Echo the request id so a caller can quote it when reporting a problem.
  app.addHook('onRequest', async (request, reply) => {
    void reply.header('x-request-id', request.id);
  });

  // Ingest metrics. onResponse runs for EVERY answer, also the 401/403/413 that auth or the body
  // limit send before the handler runs, so rejected requests are counted too.
  const metrics = deps.metrics;
  if (metrics) {
    app.addHook('onResponse', async (request, reply) => {
      if (request.method !== 'POST' || request.routeOptions.url !== '/v1/events') return;
      metrics.ingestRequests.inc({ status: String(reply.statusCode) });
      metrics.ingestDuration.observe(reply.elapsedTime / 1000);
    });
  }

  // Must run before any /v1 route is registered: it checks that each one declares config.auth.
  installAuth(app, { pool: deps.pool });

  app.setNotFoundHandler(async (request, reply) => {
    const body: ErrorBody = {
      error: { code: 'not_found', message: 'Route not found', request_id: request.id },
    };
    return reply.code(404).send(body);
  });

  app.setErrorHandler<FastifyError | HttpError>(async (err, request, reply) => {
    const body = toErrorBody(err, request.id);
    if (body.status >= 500) {
      request.log.error({ err }, 'request failed');
    }
    return reply.code(body.status).send({ error: body.error } satisfies ErrorBody);
  });

  registerHealthRoutes(app, {
    readinessChecks: deps.readinessChecks,
    readinessTimeoutMs: deps.readinessTimeoutMs,
  });
  registerMeRoutes(app);
  registerApiKeyRoutes(app);
  registerEndpointRoutes(app, deps.endpointSecurity, deps.redis);
  registerEventRoutes(app);
  registerDeliveryRoutes(app);
  registerDashboardRoutes(app, deps.redis);

  const agent = new AgentService(
    {
      pool: deps.pool,
      redis: deps.redis,
      logger: deps.logger as Logger,
      ...(metrics ? { metrics } : {}),
    },
    deps.agent ?? DEFAULT_AGENT_OPTIONS,
  );
  registerAgentRoutes(app, agent);
  // Background agent runs finish before the pool closes.
  app.addHook('onClose', async () => agent.idle());

  return app;
}

/** Maps any thrown error to the one error shape. 5xx messages stay generic: details go to logs. */
function toErrorBody(
  err: FastifyError | HttpError,
  requestId: string,
): { status: number; error: ErrorBody['error'] } {
  if (err instanceof HttpError) {
    return {
      status: err.statusCode,
      error: { code: err.code, message: err.message, request_id: requestId },
    };
  }
  const status =
    typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : 500;
  return {
    status,
    error: {
      code: status >= 500 ? 'internal_error' : (CLIENT_ERROR_CODES[status] ?? 'bad_request'),
      message: status >= 500 ? 'Internal server error' : err.message,
      request_id: requestId,
    },
  };
}

/** Codes for Fastify's own 4xx errors (raised before our handlers run). */
const CLIENT_ERROR_CODES: Record<number, string> = {
  413: 'payload_too_large',
  415: 'unsupported_media_type',
};
