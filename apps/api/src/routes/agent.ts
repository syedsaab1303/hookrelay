import {
  agentActionSchema,
  agentConfigSchema,
  agentRunDetailSchema,
  agentRunListSchema,
  decideAgentActionBodySchema,
  idParamsSchema,
  paginationQuerySchema,
  startAgentRunBodySchema,
} from '@hookrelay/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getAuth } from '../auth';
import { notFound } from '../errors';
import { approveAction, rejectAction } from '../agent/approval';
import type { AgentService } from '../agent/runner';
import { getRunDetail, listRuns } from '../agent/store';
import { optionalBody, type ZodTypeProvider } from '../zod';

/**
 * AI debugging agent (BUILD_SPEC 6.2, 7). Start and read runs: viewer+ (`agent:run`: the
 * investigation is read-only). Approve or reject proposals: operator+ (`agent:approve`), and the
 * approver also needs the action's own capability (approval.ts).
 */
export function registerAgentRoutes(app: FastifyInstance, agent: AgentService): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get(
    '/v1/agent/config',
    { config: { auth: 'agent:run' }, schema: { response: { 200: agentConfigSchema } } },
    async () => agent.config(),
  );

  r.post(
    '/v1/agent/runs',
    {
      config: { auth: 'agent:run' },
      schema: {
        body: optionalBody(startAgentRunBodySchema),
        response: { 202: z.object({ run_id: z.uuid(), status: z.literal('running') }) },
      },
    },
    async (request, reply) => {
      const started = await agent.start(getAuth(request), request.body);
      return reply.code(202).send(started);
    },
  );

  r.get(
    '/v1/agent/runs',
    {
      config: { auth: 'agent:run' },
      schema: { querystring: paginationQuerySchema, response: { 200: agentRunListSchema } },
    },
    async (request) => {
      const { page, nextCursor } = await listRuns(getAuth(request).tenant, request.query);
      return { data: page, next_cursor: nextCursor };
    },
  );

  r.get(
    '/v1/agent/runs/:id',
    {
      config: { auth: 'agent:run' },
      schema: { params: idParamsSchema, response: { 200: agentRunDetailSchema } },
    },
    async (request) => {
      const run = await getRunDetail(getAuth(request).tenant, request.params.id);
      if (!run) throw notFound('Agent run');
      return run;
    },
  );

  r.post(
    '/v1/agent/actions/:id/approve',
    {
      config: { auth: 'agent:approve' },
      schema: {
        params: idParamsSchema,
        body: optionalBody(decideAgentActionBodySchema),
        response: { 200: agentActionSchema },
      },
    },
    async (request) => approveAction(getAuth(request), request.params.id, request.body.note),
  );

  r.post(
    '/v1/agent/actions/:id/reject',
    {
      config: { auth: 'agent:approve' },
      schema: {
        params: idParamsSchema,
        body: optionalBody(decideAgentActionBodySchema),
        response: { 200: agentActionSchema },
      },
    },
    async (request) => rejectAction(getAuth(request), request.params.id, request.body.note),
  );
}
