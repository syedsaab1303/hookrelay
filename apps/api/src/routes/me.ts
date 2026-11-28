import { capabilitiesOf, meResponseSchema } from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import { getAuth } from '../auth';
import type { ZodTypeProvider } from '../zod';

/** GET /v1/me: who am I? Any valid key may call it. The dashboard uses it after login. */
export function registerMeRoutes(app: FastifyInstance): void {
  app
    .withTypeProvider<ZodTypeProvider>()
    .get(
      '/v1/me',
      { config: { auth: 'any' }, schema: { response: { 200: meResponseSchema } } },
      async (request) => {
        const auth = getAuth(request);
        return {
          tenant: { id: auth.tenantId, name: auth.tenantName },
          role: auth.role,
          key: { id: auth.keyId, name: auth.keyName, prefix: auth.keyPrefix },
          capabilities: capabilitiesOf(auth.role),
        };
      },
    );
}
