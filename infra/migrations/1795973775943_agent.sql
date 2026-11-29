-- Up Migration

-- M6 (AI debugging agent). See docs/DECISIONS.md ADR-047 and ADR-048.

-- Why a run ended without a full diagnosis: step limit, provider error, refusal, interrupted, ...
ALTER TABLE agent_runs ADD COLUMN error text;

-- At most ONE running agent run per tenant (BUILD_SPEC 7.1), enforced by the database: a second
-- INSERT with status 'running' for the same tenant fails with a unique violation, even when two
-- requests arrive at the same moment (a "check, then insert" in the API would race).
CREATE UNIQUE INDEX agent_runs_one_running_per_tenant ON agent_runs (tenant_id) WHERE status = 'running';

-- Approve / reject look actions up by tenant and status; expiry compares proposed_at.
CREATE INDEX agent_actions_tenant_status_idx ON agent_actions (tenant_id, status, proposed_at);

-- Down Migration

DROP INDEX agent_actions_tenant_status_idx;
DROP INDEX agent_runs_one_running_per_tenant;
ALTER TABLE agent_runs DROP COLUMN error;
