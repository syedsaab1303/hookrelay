import {
  eventDetailSchema,
  eventListQuerySchema,
  eventListSchema,
  idParamsSchema,
  ingestEventBodySchema,
  ingestEventHeadersSchema,
  ingestEventResponseSchema,
} from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import { getAuth } from '../auth';
import { notFound } from '../errors';
import { getEventDetail, ingestEvent, listEvents } from '../services/events';
import type { ZodTypeProvider } from '../zod';

/** Larger bodies get 413. Webhook payloads should be small; big data belongs behind a URL. */
export const MAX_EVENT_BODY_BYTES = 256 * 1024;

export function registerEventRoutes(app: FastifyInstance): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  /**
   * Send an event. 202 Accepted: it is stored and queued, not yet delivered.
   * With an Idempotency-Key, a retry of the same request returns 200 + `Idempotent-Replay: true`.
   */
  r.post(
    '/v1/events',
    {
      config: { auth: 'events:send' },
      bodyLimit: MAX_EVENT_BODY_BYTES,
      schema: {
        headers: ingestEventHeadersSchema,
        body: ingestEventBodySchema,
        response: { 200: ingestEventResponseSchema, 202: ingestEventResponseSchema },
      },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      const result = await ingestEvent(
        auth.tenant,
        request.body,
        request.headers['idempotency-key'],
      );

      // Ids and counts only: payloads are never logged.
      request.log.info(
        { event_id: result.eventId, deliveries: result.deliveries, replayed: result.replayed },
        result.replayed ? 'idempotent replay' : 'event accepted',
      );
      if (result.replayed) void reply.header('idempotent-replay', 'true');
      return reply
        .code(result.replayed ? 200 : 202)
        .send({ event_id: result.eventId, deliveries: result.deliveries });
    },
  );

  r.get(
    '/v1/events',
    {
      config: { auth: 'data:read' },
      schema: { querystring: eventListQuerySchema, response: { 200: eventListSchema } },
    },
    async (request) => {
      const { page, nextCursor } = await listEvents(getAuth(request).tenant, request.query);
      return { data: page, next_cursor: nextCursor };
    },
  );

  r.get(
    '/v1/events/:id',
    {
      config: { auth: 'data:read' },
      schema: { params: idParamsSchema, response: { 200: eventDetailSchema } },
    },
    async (request) => {
      const event = await getEventDetail(getAuth(request).tenant, request.params.id);
      if (!event) throw notFound('Event');
      return event;
    },
  );
}
