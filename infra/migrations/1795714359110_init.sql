-- Up Migration

-- HookRelay initial schema (BUILD_SPEC section 6.1).
-- Rule: every table with tenant data has tenant_id, and every application query filters by the
-- tenant of the authenticated API key. tenant_id never comes from a request body or from LLM output.
-- Indexes added beyond the spec are marked "(added)" and explained in docs/DECISIONS.md.

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE api_role AS ENUM ('admin', 'operator', 'viewer', 'ingest');

CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  role api_role NOT NULL,
  key_prefix text NOT NULL,                 -- shown in UI, e.g. hr_live_ab12cd34
  key_hash bytea NOT NULL UNIQUE,           -- sha256 of the full key (keys are 256-bit random)
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX api_keys_tenant_idx ON api_keys (tenant_id);                          -- (added)

CREATE TABLE endpoints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  url text NOT NULL,
  description text,
  event_types text[] NOT NULL DEFAULT '{*}',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  rate_limit_per_sec int NOT NULL DEFAULT 10 CHECK (rate_limit_per_sec BETWEEN 1 AND 1000),
  rate_limit_burst int NOT NULL DEFAULT 20 CHECK (rate_limit_burst BETWEEN 1 AND 5000),
  timeout_ms int NOT NULL DEFAULT 10000 CHECK (timeout_ms BETWEEN 1000 AND 30000),
  pause_reason text,
  paused_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX endpoints_tenant_idx ON endpoints (tenant_id);

CREATE TABLE endpoint_secrets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  endpoint_id uuid NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  secret_enc bytea NOT NULL,                -- AES-256-GCM (iv | tag | ciphertext)
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz                    -- NULL = current secret
);
CREATE INDEX endpoint_secrets_endpoint_idx ON endpoint_secrets (endpoint_id);       -- (added)

CREATE TABLE events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  type text NOT NULL,
  payload jsonb NOT NULL,
  idempotency_key text,
  request_hash bytea,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX events_tenant_created_idx ON events (tenant_id, created_at DESC);

CREATE TABLE deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  event_id uuid NOT NULL REFERENCES events(id),
  endpoint_id uuid NOT NULL REFERENCES endpoints(id),
  status text NOT NULL CHECK (status IN
    ('pending', 'in_flight', 'retrying', 'delivered', 'dead', 'parked')),
  attempt_count int NOT NULL DEFAULT 0,     -- lifetime
  round int NOT NULL DEFAULT 1,             -- increments on replay
  round_attempts int NOT NULL DEFAULT 0,    -- attempts in the current round
  next_attempt_at timestamptz,
  lease_owner text,
  lease_expires_at timestamptz,
  last_status_code int,
  last_error text,
  delivered_at timestamptz,
  dead_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, endpoint_id)
);
CREATE INDEX deliveries_tenant_status_idx ON deliveries (tenant_id, status, created_at DESC);
CREATE INDEX deliveries_endpoint_idx ON deliveries (endpoint_id, created_at DESC);
-- Partial indexes: each one only contains rows in one state, so the reconciler's scans stay small.
CREATE INDEX deliveries_retry_due_idx ON deliveries (next_attempt_at) WHERE status = 'retrying';
CREATE INDEX deliveries_lease_idx ON deliveries (lease_expires_at) WHERE status = 'in_flight';
CREATE INDEX deliveries_pending_idx ON deliveries (created_at) WHERE status = 'pending';

CREATE TABLE delivery_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id uuid NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL,
  attempt_no int NOT NULL,
  round int NOT NULL,
  outcome text NOT NULL CHECK (outcome IN
    ('in_flight', 'success', 'http_error', 'timeout', 'network_error', 'ssrf_blocked', 'lease_expired')),
  status_code int,
  latency_ms int,
  error_class text,
  response_snippet text,                    -- max 2 KB, sanitised
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (delivery_id, attempt_no)          -- second safety net against double attempts
);

CREATE TABLE outbox (
  id bigserial PRIMARY KEY,
  topic text NOT NULL,
  key text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
CREATE INDEX outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;
-- (added) lets the cleanup job delete published rows older than 24 h without a full scan.
CREATE INDEX outbox_published_idx ON outbox (published_at) WHERE published_at IS NOT NULL;

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  actor_key_id uuid,
  actor_role text,
  action text NOT NULL,                     -- e.g. endpoint.pause, delivery.replay, agent.action.approve
  target_type text,
  target_id text,
  details jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_tenant_created_idx ON audit_log (tenant_id, created_at DESC); -- (added)

-- Agent (BUILD_SPEC section 7)
CREATE TABLE agent_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  created_by_key_id uuid NOT NULL REFERENCES api_keys(id),
  endpoint_id uuid REFERENCES endpoints(id),
  goal text NOT NULL,
  status text NOT NULL CHECK (status IN
    ('running', 'awaiting_approval', 'completed', 'failed', 'step_limit', 'cancelled')),
  llm_provider text,
  llm_model text,
  diagnosis jsonb,
  input_tokens int NOT NULL DEFAULT 0,
  output_tokens int NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX agent_runs_tenant_started_idx ON agent_runs (tenant_id, started_at DESC); -- (added)

CREATE TABLE agent_steps (
  id bigserial PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  idx int NOT NULL,
  kind text NOT NULL CHECK (kind IN ('llm', 'tool_call', 'tool_result', 'guardrail')),
  name text,
  input jsonb,
  output jsonb,
  error text,
  latency_ms int,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, idx)                      -- (added) one step per position in a run
);

CREATE TABLE agent_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL,
  tool text NOT NULL,
  args jsonb NOT NULL,
  status text NOT NULL CHECK (status IN
    ('pending_approval', 'approved', 'rejected', 'executed', 'failed', 'expired')),
  proposed_at timestamptz NOT NULL DEFAULT now(),
  decided_by_key_id uuid,
  decided_at timestamptz,
  decision_note text,
  executed_at timestamptz,
  result jsonb
);
CREATE INDEX agent_actions_run_idx ON agent_actions (run_id);                      -- (added)

-- Down Migration

DROP TABLE agent_actions;
DROP TABLE agent_steps;
DROP TABLE agent_runs;
DROP TABLE audit_log;
DROP TABLE outbox;
DROP TABLE delivery_attempts;
DROP TABLE deliveries;
DROP TABLE events;
DROP TABLE endpoint_secrets;
DROP TABLE endpoints;
DROP TABLE api_keys;
DROP TYPE api_role;
DROP TABLE tenants;
