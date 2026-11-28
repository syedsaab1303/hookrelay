import {
  auditLogListSchema,
  paginationQuerySchema,
  statsSchema,
  type Redis,
} from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import { getAuth } from '../auth';
import { listAuditLog } from '../services/audit';
import { tenantStats } from '../services/stats';
import type { ZodTypeProvider } from '../zod';

/**
 * Read-only routes behind the dashboard (M5).
 * GET /v1/stats: viewer+ (`data:read`). GET /v1/audit-log: admin only (`admin:manage`).
 */
export function registerDashboardRoutes(app: FastifyInstance, redis: Redis): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get(
    '/v1/stats',
    { config: { auth: 'data:read' }, schema: { response: { 200: statsSchema } } },
    async (request) => tenantStats(getAuth(request).tenant, redis),
  );

  r.get(
    '/v1/audit-log',
    {
      config: { auth: 'admin:manage' },
      schema: { querystring: paginationQuerySchema, response: { 200: auditLogListSchema } },
    },
    async (request) => {
      const { page, nextCursor } = await listAuditLog(getAuth(request).tenant, request.query);
      return { data: page, next_cursor: nextCursor };
    },
  );
}
