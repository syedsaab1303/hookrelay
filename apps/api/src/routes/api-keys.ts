import {
  apiKeyListSchema,
  createApiKeyBodySchema,
  createdApiKeySchema,
  idParamsSchema,
  paginationQuerySchema,
} from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import { getAuth } from '../auth';
import { notFound } from '../errors';
import { createApiKey, listApiKeys, revokeApiKey } from '../services/api-keys';
import type { ZodTypeProvider } from '../zod';

/** API key management. Admin only (capability `admin:manage`). */
export function registerApiKeyRoutes(app: FastifyInstance): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    '/v1/api-keys',
    {
      config: { auth: 'admin:manage' },
      schema: { body: createApiKeyBodySchema, response: { 201: createdApiKeySchema } },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      const created = await createApiKey(
        auth.tenant,
        { keyId: auth.keyId, role: auth.role },
        request.body,
      );
      return reply.code(201).send(created);
    },
  );

  r.get(
    '/v1/api-keys',
    {
      config: { auth: 'admin:manage' },
      schema: { querystring: paginationQuerySchema, response: { 200: apiKeyListSchema } },
    },
    async (request) => {
      const { page, nextCursor } = await listApiKeys(getAuth(request).tenant, request.query);
      return { data: page, next_cursor: nextCursor };
    },
  );

  r.delete(
    '/v1/api-keys/:id',
    { config: { auth: 'admin:manage' }, schema: { params: idParamsSchema } },
    async (request, reply) => {
      const auth = getAuth(request);
      const found = await revokeApiKey(
        auth.tenant,
        { keyId: auth.keyId, role: auth.role },
        request.params.id,
      );
      if (!found) throw notFound('API key');
      return reply.code(204).send();
    },
  );
}
