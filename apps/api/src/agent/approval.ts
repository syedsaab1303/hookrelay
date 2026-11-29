import { can } from '@hookrelay/core';
import { actorOf, type AuthContext } from '../auth';
import { forbidden, HttpError, notFound } from '../errors';
import { writeAudit } from '../services/audit';
import { replayDeadForEndpoint } from '../services/deliveries';
import { getEndpoint, pauseEndpoint, resumeEndpoint, sendTestEvent } from '../services/endpoints';
import {
  ACTION_COLUMNS,
  completeRunIfDecided,
  expireStaleProposals,
  getAction,
  PROPOSAL_TTL_MINUTES,
  type ActionRow,
} from './store';
import { ACTION_CAPABILITY, AGENT_TOOLS, ToolError, type ActionTool } from './tools';

/**
 * Human approval of the agent's proposals (BUILD_SPEC 7.1, [HAND]).
 * Tests: apps/api/test/agent.int.test.ts.
 *
 * The agent has NO identity and NO rights of its own. A proposal is only a row. When a human approves
 * it, it runs with the APPROVER's tenant and role, through the same service functions the normal API
 * uses: so the agent can never do more than the person who clicks "Approve" could do by hand.
 * (Otherwise it would be a "confused deputy": a low-privilege caller getting a privileged helper to
 * act for them.)
 */

const ttl = `make_interval(mins => ${PROPOSAL_TTL_MINUTES})`;

export async function approveAction(
  auth: AuthContext,
  actionId: string,
  note: string | undefined,
): Promise<ActionRow> {
  const scope = auth.tenant;
  await expireStaleProposals(scope);

  // 1. Only actions of the caller's tenant exist for the caller (another tenant's id is a 404).
  const action = await getAction(scope, actionId);
  if (!action) throw notFound('Action');

  // 2. The approver needs the action's OWN capability (e.g. deliveries:replay), not only
  //    agent:approve. The route already required agent:approve.
  const capability = ACTION_CAPABILITY[action.tool as ActionTool];
  if (!capability) throw new HttpError(422, 'unknown_action', `Unknown action tool ${action.tool}`);
  if (!can(auth.role, capability)) throw forbidden();

  // 3. Idempotent: approving an action that was already approved returns it as it is, never runs it again.
  if (action.status === 'approved' || action.status === 'executed' || action.status === 'failed') {
    return action;
  }
  if (action.status === 'rejected') {
    throw new HttpError(409, 'action_rejected', 'This proposal was rejected.');
  }
  if (action.status === 'expired') {
    throw new HttpError(
      409,
      'action_expired',
      `Proposals expire after ${PROPOSAL_TTL_MINUTES} minutes.`,
    );
  }

  // 4. Claim it: ONE conditional UPDATE. Two approvers clicking at the same moment: PostgreSQL locks
  //    the row, the second UPDATE re-checks `status = 'pending_approval'`, matches nothing, and the
  //    action runs exactly once.
  const [claimed] = await scope.query<ActionRow>(
    `UPDATE agent_actions a
        SET status = 'approved', decided_by_key_id = $3, decided_at = now(), decision_note = $4
      WHERE a.tenant_id = $1 AND a.id = $2 AND a.status = 'pending_approval'
        AND a.proposed_at > now() - ${ttl}
      RETURNING ${ACTION_COLUMNS}`,
    [actionId, auth.keyId, note ?? null],
  );
  if (!claimed) {
    const now = await getAction(scope, actionId);
    if (now && now.status !== 'pending_approval') return approveAction(auth, actionId, note); // decided meanwhile
    throw new HttpError(
      409,
      'action_expired',
      `Proposals expire after ${PROPOSAL_TTL_MINUTES} minutes.`,
    );
  }

  // 5. Execute as the approver. Arguments and state are checked AGAIN: the proposal may be minutes old.
  let status: 'executed' | 'failed' = 'executed';
  let result: unknown;
  try {
    result = await execute(auth, claimed.tool as ActionTool, claimed.args);
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    status = 'failed';
    result = { error: err.code, message: err.message };
  }

  const [done] = await scope.query<ActionRow>(
    `UPDATE agent_actions a SET status = $3, executed_at = now(), result = $4::jsonb
      WHERE a.tenant_id = $1 AND a.id = $2 AND a.status = 'approved'
      RETURNING ${ACTION_COLUMNS}`,
    [actionId, status, JSON.stringify(result)],
  );
  await writeAudit(scope, actorOf(auth), {
    action: 'agent.action.approve',
    targetType: 'agent_action',
    targetId: actionId,
    details: { tool: claimed.tool, run_id: claimed.run_id, outcome: status },
  });
  await completeRunIfDecided(scope, claimed.run_id);
  return done ?? claimed;
}

export async function rejectAction(
  auth: AuthContext,
  actionId: string,
  note: string | undefined,
): Promise<ActionRow> {
  const scope = auth.tenant;
  await expireStaleProposals(scope);
  const [rejected] = await scope.query<ActionRow>(
    `UPDATE agent_actions a
        SET status = 'rejected', decided_by_key_id = $3, decided_at = now(), decision_note = $4
      WHERE a.tenant_id = $1 AND a.id = $2 AND a.status = 'pending_approval'
      RETURNING ${ACTION_COLUMNS}`,
    [actionId, auth.keyId, note ?? null],
  );
  if (!rejected) {
    const action = await getAction(scope, actionId);
    if (!action) throw notFound('Action');
    if (action.status === 'rejected') return action; // idempotent
    throw new HttpError(
      409,
      `action_${action.status}`,
      `This proposal is already ${action.status}.`,
    );
  }
  await writeAudit(scope, actorOf(auth), {
    action: 'agent.action.reject',
    targetType: 'agent_action',
    targetId: actionId,
    details: { tool: rejected.tool, run_id: rejected.run_id },
  });
  await completeRunIfDecided(scope, rejected.run_id);
  return rejected;
}

/** Runs an approved proposal with the approver's tenant and role (their key is the audit actor). */
async function execute(auth: AuthContext, tool: ActionTool, rawArgs: unknown): Promise<unknown> {
  const definition = AGENT_TOOLS.find((t) => t.name === tool);
  const checked = definition?.validate(rawArgs);
  if (!checked?.ok)
    throw new ToolError('invalid_args', 'The stored arguments are no longer valid.');
  const args = checked.args as { endpoint_id: string; reason?: string; max?: number };

  const endpoint = await getEndpoint(auth.tenant, args.endpoint_id);
  if (!endpoint) throw new ToolError('not_found', 'The endpoint no longer exists.');
  const actor = actorOf(auth);

  switch (tool) {
    case 'propose_pause_endpoint': {
      if (endpoint.status === 'paused') throw new ToolError('already_paused', 'Already paused.');
      await pauseEndpoint(
        auth.tenant,
        actor,
        endpoint.id,
        `AI agent proposal: ${args.reason ?? ''}`.trim(),
      );
      return { endpoint_id: endpoint.id, status: 'paused' };
    }
    case 'propose_resume_endpoint': {
      if (endpoint.status !== 'paused')
        throw new ToolError('not_paused', 'The endpoint is not paused.');
      const resumed = await resumeEndpoint(auth.tenant, actor, endpoint.id);
      return { endpoint_id: endpoint.id, status: 'active', released: resumed?.released ?? 0 };
    }
    case 'propose_replay_dead': {
      const ids = await replayDeadForEndpoint(auth.tenant, actor, endpoint.id, args.max ?? 100);
      return { endpoint_id: endpoint.id, replayed: ids.length };
    }
    case 'propose_send_test_event': {
      const sent = await sendTestEvent(auth.tenant, actor, endpoint.id);
      return { endpoint_id: endpoint.id, event_id: sent?.eventId ?? null };
    }
  }
}
