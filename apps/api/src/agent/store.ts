import type { LlmUsage, TenantScope } from '@hookrelay/core';
import { HttpError } from '../errors';
import { parseCursor } from '../services/cursor';
import { toPage } from '@hookrelay/core';
import type { RunRecorder, StepRecord } from './loop';

/**
 * Persistence of agent runs (BUILD_SPEC 6.1 agent tables): the run, every step (the audit trail) and
 * the proposed actions. Every query is tenant-scoped ($1 = the caller's tenant).
 */

/** Proposals expire this long after they were made (BUILD_SPEC 7.1). */
export const PROPOSAL_TTL_MINUTES = 30;
/** A step's input/output is cut to about this many characters of JSON before it is stored. */
const MAX_STORED_JSON = 16_000;

export type RunStatus =
  'running' | 'awaiting_approval' | 'completed' | 'failed' | 'step_limit' | 'cancelled';

export interface RunRow {
  id: string;
  endpoint_id: string | null;
  goal: string;
  status: RunStatus;
  llm_provider: string | null;
  llm_model: string | null;
  diagnosis: Record<string, unknown> | null;
  input_tokens: number;
  output_tokens: number;
  error: string | null;
  started_at: Date;
  finished_at: Date | null;
  category: string | null;
  cursor_created_at: string;
}

export interface ActionRow {
  id: string;
  run_id: string;
  tool: string;
  args: Record<string, unknown>;
  status: 'pending_approval' | 'approved' | 'rejected' | 'executed' | 'failed' | 'expired';
  proposed_at: Date;
  expires_at: Date;
  decided_by_key_id: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  executed_at: Date | null;
  result: unknown;
}

const RUN_COLUMNS = `r.id, r.endpoint_id, r.goal, r.status, r.llm_provider, r.llm_model, r.diagnosis,
  r.input_tokens, r.output_tokens, r.error, r.started_at, r.finished_at,
  r.diagnosis->>'category' AS category, r.started_at::text AS cursor_created_at`;

export const ACTION_COLUMNS = `a.id, a.run_id, a.tool, a.args, a.status, a.proposed_at,
  a.proposed_at + make_interval(mins => ${PROPOSAL_TTL_MINUTES}) AS expires_at,
  a.decided_by_key_id, a.decided_at, a.decision_note, a.executed_at, a.result`;

/** Postgres error code for a unique violation. */
const UNIQUE_VIOLATION = '23505';

export async function createRun(
  scope: TenantScope,
  input: {
    createdByKeyId: string;
    endpointId: string | null;
    goal: string;
    provider: string;
    model: string;
  },
): Promise<string> {
  try {
    const [row] = await scope.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, created_by_key_id, endpoint_id, goal, status, llm_provider, llm_model)
       VALUES ($1, $2, $3, $4, 'running', $5, $6)
       RETURNING id`,
      [input.createdByKeyId, input.endpointId, input.goal, input.provider, input.model],
    );
    if (!row) throw new Error('agent_runs insert returned no row');
    return row.id;
  } catch (err) {
    // The partial unique index agent_runs_one_running_per_tenant: one running run per tenant.
    if ((err as { code?: string }).code === UNIQUE_VIOLATION) {
      throw new HttpError(
        409,
        'agent_run_in_progress',
        'An agent run is already in progress for this account; wait for it to finish.',
      );
    }
    throw err;
  }
}

/**
 * Runs left `running` by an API process that died (crash, deploy) are closed as failed, so they do not
 * block the tenant forever (one running run per tenant).
 */
export async function failStaleRuns(scope: TenantScope, olderThanMs: number): Promise<number> {
  const rows = await scope.query(
    `UPDATE agent_runs SET status = 'failed', error = 'interrupted', finished_at = now()
      WHERE tenant_id = $1 AND status = 'running'
        AND started_at < now() - make_interval(secs => $2::double precision / 1000)
      RETURNING id`,
    [olderThanMs],
  );
  return rows.length;
}

export async function runsStartedInLastHour(scope: TenantScope): Promise<number> {
  const [row] = await scope.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM agent_runs
      WHERE tenant_id = $1 AND started_at > now() - interval '1 hour'`,
  );
  return row?.n ?? 0;
}

/** Writes the audit trail of a run: one agent_steps row per step, numbered in order. */
export function stepRecorder(scope: TenantScope, runId: string): RunRecorder {
  let idx = 0;
  return {
    async record(step: StepRecord) {
      idx += 1;
      // agent_steps has no tenant_id: the row is inserted through its run, which must be ours.
      await scope.query(
        `INSERT INTO agent_steps (run_id, idx, kind, name, input, output, error, latency_ms)
         SELECT r.id, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9
           FROM agent_runs r WHERE r.tenant_id = $1 AND r.id = $2`,
        [
          runId,
          idx,
          step.kind,
          step.name,
          storable(step.input),
          storable(step.output),
          step.error ?? null,
          step.latencyMs ?? null,
        ],
      );
    },
  };
}

/** JSON for a jsonb column, cut if huge (the trail keeps metadata, not megabytes). */
function storable(value: unknown): string | null {
  if (value === undefined) return null;
  const json = JSON.stringify(value);
  return json.length <= MAX_STORED_JSON
    ? json
    : JSON.stringify({ truncated: true, preview: json.slice(0, MAX_STORED_JSON) });
}

export async function finishRun(
  scope: TenantScope,
  runId: string,
  result: {
    status: Exclude<RunStatus, 'running'>;
    diagnosis: Record<string, unknown> | null;
    error: string | null;
    usage: LlmUsage;
  },
): Promise<void> {
  await scope.query(
    `UPDATE agent_runs
        SET status = $3, diagnosis = $4::jsonb, error = $5, input_tokens = $6, output_tokens = $7,
            finished_at = now()
      WHERE tenant_id = $1 AND id = $2 AND status = 'running'`,
    [
      runId,
      result.status,
      result.diagnosis === null ? null : JSON.stringify(result.diagnosis),
      result.error,
      result.usage.inputTokens,
      result.usage.outputTokens,
    ],
  );
}

export async function pendingActionCount(scope: TenantScope, runId: string): Promise<number> {
  const [row] = await scope.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM agent_actions
      WHERE tenant_id = $1 AND run_id = $2 AND status = 'pending_approval'`,
    [runId],
  );
  return row?.n ?? 0;
}

/**
 * Proposals older than the TTL become `expired` (lazily, when a run or action is read or decided).
 * A run waiting only on expired proposals is then completed.
 */
export async function expireStaleProposals(scope: TenantScope): Promise<void> {
  const expired = await scope.query<{ run_id: string }>(
    `UPDATE agent_actions SET status = 'expired'
      WHERE tenant_id = $1 AND status = 'pending_approval'
        AND proposed_at < now() - make_interval(mins => ${PROPOSAL_TTL_MINUTES})
      RETURNING run_id`,
  );
  for (const runId of new Set(expired.map((r) => r.run_id))) {
    await completeRunIfDecided(scope, runId);
  }
}

/** awaiting_approval -> completed once no proposal of the run is pending or being executed. */
export async function completeRunIfDecided(scope: TenantScope, runId: string): Promise<void> {
  await scope.query(
    `UPDATE agent_runs r SET status = 'completed'
      WHERE r.tenant_id = $1 AND r.id = $2 AND r.status = 'awaiting_approval'
        AND NOT EXISTS (
          SELECT 1 FROM agent_actions a
           WHERE a.tenant_id = $1 AND a.run_id = r.id AND a.status IN ('pending_approval', 'approved')
        )`,
    [runId],
  );
}

export async function listRuns(
  scope: TenantScope,
  options: { limit: number; cursor?: string | undefined },
): Promise<{ page: RunRow[]; nextCursor: string | null }> {
  const cursor = parseCursor(options.cursor);
  const rows = await scope.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM agent_runs r
      WHERE r.tenant_id = $1
        AND ($2::timestamptz IS NULL OR (r.started_at, r.id) < ($2::timestamptz, $3::uuid))
      ORDER BY r.started_at DESC, r.id DESC
      LIMIT $4`,
    [cursor?.createdAt ?? null, cursor?.id ?? null, options.limit + 1],
  );
  return toPage(rows, options.limit);
}

export interface StepRow {
  idx: number;
  kind: StepRecord['kind'];
  name: string | null;
  input: unknown;
  output: unknown;
  error: string | null;
  latency_ms: number | null;
  created_at: Date;
}

export async function getRunDetail(
  scope: TenantScope,
  runId: string,
): Promise<(RunRow & { steps: StepRow[]; actions: ActionRow[] }) | null> {
  await expireStaleProposals(scope);
  const [run] = await scope.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM agent_runs r WHERE r.tenant_id = $1 AND r.id = $2`,
    [runId],
  );
  if (!run) return null;
  const [steps, actions] = await Promise.all([
    scope.query<StepRow>(
      `SELECT s.idx, s.kind, s.name, s.input, s.output, s.error, s.latency_ms, s.created_at
         FROM agent_steps s JOIN agent_runs r ON r.id = s.run_id
        WHERE r.tenant_id = $1 AND s.run_id = $2
        ORDER BY s.idx`,
      [runId],
    ),
    scope.query<ActionRow>(
      `SELECT ${ACTION_COLUMNS} FROM agent_actions a
        WHERE a.tenant_id = $1 AND a.run_id = $2 ORDER BY a.proposed_at`,
      [runId],
    ),
  ]);
  return { ...run, steps, actions };
}

export async function getAction(scope: TenantScope, actionId: string): Promise<ActionRow | null> {
  const [row] = await scope.query<ActionRow>(
    `SELECT ${ACTION_COLUMNS} FROM agent_actions a WHERE a.tenant_id = $1 AND a.id = $2`,
    [actionId],
  );
  return row ?? null;
}
