import {
  bulkReplayBodySchema,
  bulkReplayResponseSchema,
  createdEndpointSchema,
  createEndpointBodySchema,
  endpointHealthSchema,
  endpointListQuerySchema,
  endpointSchema,
  endpointWithBreakerListSchema,
  endpointWithBreakerSchema,
  idParamsSchema,
  ingestEventResponseSchema,
  pauseEndpointBodySchema,
  resumedEndpointSchema,
  rotatedSecretSchema,
  rotateSecretBodySchema,
  updateEndpointBodySchema,
  type Redis,
} from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import { actorOf, getAuth } from '../auth';
import { notFound } from '../errors';
import { replayDeadForEndpoint } from '../services/deliveries';
import {
  breakerStates,
  createEndpoint,
  endpointHealth,
  getEndpoint,
  listEndpoints,
  pauseEndpoint,
  resumeEndpoint,
  rotateSecret,
  sendTestEvent,
  updateEndpoint,
  type EndpointSecurity,
} from '../services/endpoints';
import { optionalBody, type ZodTypeProvider } from '../zod';

/**
 * Endpoints = the customer URLs HookRelay delivers to.
 * Read, health: viewer+ (`data:read`). Create, change, pause, resume, test: operator+
 * (`endpoints:manage`). Bulk replay: operator+ (`deliveries:replay`). Rotate secret: admin only.
 */
export function registerEndpointRoutes(
  app: FastifyInstance,
  security: EndpointSecurity,
  redis: Redis,
): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    '/v1/endpoints',
    {
      config: { auth: 'endpoints:manage' },
      schema: { body: createEndpointBodySchema, response: { 201: createdEndpointSchema } },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      const created = await createEndpoint(auth.tenant, actorOf(auth), request.body, security);
      return reply.code(201).send(created);
    },
  );

  r.get(
    '/v1/endpoints',
    {
      config: { auth: 'data:read' },
      schema: {
        querystring: endpointListQuerySchema,
        response: { 200: endpointWithBreakerListSchema },
      },
    },
    async (request) => {
      const { page, nextCursor } = await listEndpoints(getAuth(request).tenant, request.query);
      const states = await breakerStates(
        redis,
        page.map((e) => e.id),
      );
      return {
        data: page.map((e) => ({ ...e, breaker_state: states.get(e.id) ?? 'unknown' })),
        next_cursor: nextCursor,
      };
    },
  );

  r.get(
    '/v1/endpoints/:id',
    {
      config: { auth: 'data:read' },
      schema: { params: idParamsSchema, response: { 200: endpointWithBreakerSchema } },
    },
    async (request) => {
      const endpoint = await getEndpoint(getAuth(request).tenant, request.params.id);
      if (!endpoint) throw notFound('Endpoint');
      const states = await breakerStates(redis, [endpoint.id]);
      return { ...endpoint, breaker_state: states.get(endpoint.id) ?? 'unknown' };
    },
  );

  r.patch(
    '/v1/endpoints/:id',
    {
      config: { auth: 'endpoints:manage' },
      schema: {
        params: idParamsSchema,
        body: updateEndpointBodySchema,
        response: { 200: endpointSchema },
      },
    },
    async (request) => {
      const auth = getAuth(request);
      const updated = await updateEndpoint(
        auth.tenant,
        actorOf(auth),
        request.params.id,
        request.body,
        security,
      );
      if (!updated) throw notFound('Endpoint');
      return updated;
    },
  );

  r.post(
    '/v1/endpoints/:id/pause',
    {
      config: { auth: 'endpoints:manage' },
      schema: {
        params: idParamsSchema,
        body: optionalBody(pauseEndpointBodySchema),
        response: { 200: endpointSchema },
      },
    },
    async (request) => {
      const auth = getAuth(request);
      const paused = await pauseEndpoint(
        auth.tenant,
        actorOf(auth),
        request.params.id,
        request.body.reason,
      );
      if (!paused) throw notFound('Endpoint');
      return paused;
    },
  );

  r.post(
    '/v1/endpoints/:id/resume',
    {
      config: { auth: 'endpoints:manage' },
      schema: { params: idParamsSchema, response: { 200: resumedEndpointSchema } },
    },
    async (request) => {
      const auth = getAuth(request);
      const resumed = await resumeEndpoint(auth.tenant, actorOf(auth), request.params.id);
      if (!resumed) throw notFound('Endpoint');
      return resumed;
    },
  );

  r.post(
    '/v1/endpoints/:id/test',
    {
      config: { auth: 'endpoints:manage' },
      schema: { params: idParamsSchema, response: { 202: ingestEventResponseSchema } },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      const sent = await sendTestEvent(auth.tenant, actorOf(auth), request.params.id);
      if (!sent) throw notFound('Endpoint');
      return reply.code(202).send({ event_id: sent.eventId, deliveries: sent.deliveries });
    },
  );

  /** Admin only. The new secret is shown once; the old one keeps signing during the overlap. */
  r.post(
    '/v1/endpoints/:id/rotate-secret',
    {
      config: { auth: 'secrets:rotate' },
      schema: {
        params: idParamsSchema,
        body: optionalBody(rotateSecretBodySchema),
        response: { 200: rotatedSecretSchema },
      },
    },
    async (request) => {
      const auth = getAuth(request);
      const rotated = await rotateSecret(
        auth.tenant,
        actorOf(auth),
        request.params.id,
        request.body.overlap_seconds,
        security,
      );
      if (!rotated) throw notFound('Endpoint');
      return rotated;
    },
  );

  r.get(
    '/v1/endpoints/:id/health',
    {
      config: { auth: 'data:read' },
      schema: { params: idParamsSchema, response: { 200: endpointHealthSchema } },
    },
    async (request) => endpointHealth(getAuth(request).tenant, redis, request.params.id),
  );

  /** Bulk replay of this endpoint's dead deliveries (oldest first), at most `max` (cap 1000). */
  r.post(
    '/v1/endpoints/:id/replay',
    {
      config: { auth: 'deliveries:replay' },
      schema: {
        params: idParamsSchema,
        body: optionalBody(bulkReplayBodySchema),
        response: { 200: bulkReplayResponseSchema },
      },
    },
    async (request) => {
      const auth = getAuth(request);
      const ids = await replayDeadForEndpoint(
        auth.tenant,
        actorOf(auth),
        request.params.id,
        request.body.max,
      );
      return { replayed: ids.length, delivery_ids: ids };
    },
  );
}
