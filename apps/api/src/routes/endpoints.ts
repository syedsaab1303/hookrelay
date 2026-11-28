import {
  createdEndpointSchema,
  createEndpointBodySchema,
  endpointListQuerySchema,
  endpointListSchema,
  endpointSchema,
  idParamsSchema,
  updateEndpointBodySchema,
} from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import { actorOf, getAuth } from '../auth';
import { notFound } from '../errors';
import {
  createEndpoint,
  getEndpoint,
  listEndpoints,
  updateEndpoint,
  type EndpointSecurity,
} from '../services/endpoints';
import type { ZodTypeProvider } from '../zod';

/**
 * Endpoints = the customer URLs HookRelay delivers to.
 * Read: viewer+ (`data:read`). Create / change: operator+ (`endpoints:manage`).
 * Pause, resume, test event, rotate secret and health arrive with the features they control (M3-M4).
 */
export function registerEndpointRoutes(app: FastifyInstance, security: EndpointSecurity): void {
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
      schema: { querystring: endpointListQuerySchema, response: { 200: endpointListSchema } },
    },
    async (request) => {
      const { page, nextCursor } = await listEndpoints(getAuth(request).tenant, request.query);
      return { data: page, next_cursor: nextCursor };
    },
  );

  r.get(
    '/v1/endpoints/:id',
    {
      config: { auth: 'data:read' },
      schema: { params: idParamsSchema, response: { 200: endpointSchema } },
    },
    async (request) => {
      const endpoint = await getEndpoint(getAuth(request).tenant, request.params.id);
      if (!endpoint) throw notFound('Endpoint');
      return endpoint;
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
}
