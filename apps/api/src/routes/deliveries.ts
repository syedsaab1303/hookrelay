import {
  deliveryDetailSchema,
  deliveryListQuerySchema,
  deliveryListSchema,
  deliverySchema,
  idParamsSchema,
} from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import { actorOf, getAuth } from '../auth';
import { notFound } from '../errors';
import { getDeliveryDetail, listDeliveries, replayDelivery } from '../services/deliveries';
import type { ZodTypeProvider } from '../zod';

/**
 * Deliveries (one per event and endpoint). Read: viewer+. Replay: operator+ (`deliveries:replay`).
 * The dead-letter list is `GET /v1/deliveries?status=dead`.
 */
export function registerDeliveryRoutes(app: FastifyInstance): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get(
    '/v1/deliveries',
    {
      config: { auth: 'data:read' },
      schema: { querystring: deliveryListQuerySchema, response: { 200: deliveryListSchema } },
    },
    async (request) => {
      const { page, nextCursor } = await listDeliveries(getAuth(request).tenant, request.query);
      return { data: page, next_cursor: nextCursor };
    },
  );

  r.get(
    '/v1/deliveries/:id',
    {
      config: { auth: 'data:read' },
      schema: { params: idParamsSchema, response: { 200: deliveryDetailSchema } },
    },
    async (request) => {
      const delivery = await getDeliveryDetail(getAuth(request).tenant, request.params.id);
      if (!delivery) throw notFound('Delivery');
      return delivery;
    },
  );

  /** Dead only (409 otherwise). Starts a new round: the retry budget restarts, history is kept. */
  r.post(
    '/v1/deliveries/:id/replay',
    {
      config: { auth: 'deliveries:replay' },
      schema: { params: idParamsSchema, response: { 200: deliverySchema } },
    },
    async (request) => {
      const auth = getAuth(request);
      return replayDelivery(auth.tenant, actorOf(auth), request.params.id);
    },
  );
}
