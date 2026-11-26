import type { FastifyInstance } from 'fastify';
import { runReadinessChecks, type ReadinessCheck } from '../readiness';

export interface HealthRouteDeps {
  readinessChecks: readonly ReadinessCheck[];
  readinessTimeoutMs: number;
}

/**
 * Liveness vs readiness:
 * - GET /healthz: "is the process alive?" Never touches dependencies, so a database outage
 *   does not make an orchestrator restart healthy API processes.
 * - GET /readyz: "can it serve traffic?" Checks PostgreSQL, Redis and Kafka. Returns 503 if any is down.
 *   Only ok/fail per dependency is returned; error details go to the logs, not to unauthenticated callers.
 */
export function registerHealthRoutes(app: FastifyInstance, deps: HealthRouteDeps): void {
  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/readyz', async (request, reply) => {
    const outcomes = await runReadinessChecks(deps.readinessChecks, deps.readinessTimeoutMs);
    const ready = outcomes.every((outcome) => outcome.ok);

    for (const outcome of outcomes) {
      if (!outcome.ok) {
        request.log.warn(
          { check: outcome.name, latency_ms: outcome.latencyMs, err: outcome.error },
          'readiness check failed',
        );
      }
    }

    const checks = Object.fromEntries(
      outcomes.map((outcome) => [outcome.name, outcome.ok ? 'ok' : 'fail']),
    );
    return reply.code(ready ? 200 : 503).send({ status: ready ? 'ok' : 'unavailable', checks });
  });
}
