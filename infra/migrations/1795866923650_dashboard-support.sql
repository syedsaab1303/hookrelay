-- Up Migration

-- M5 (dashboard) support. See docs/DECISIONS.md ADR-042 and ADR-043.

-- Why a `retrying` delivery is waiting although no attempt failed: the worker DEFERRED it (BUILD_SPEC
-- 5.4, no attempt used) because the endpoint's circuit breaker was open, its rate limit had no token,
-- or its signing secret could not be used (ADR-043). NULL = an ordinary backoff after a failed attempt.
-- Set by the worker's deferral, cleared by the next lease claim. The dashboard's "why delayed?" chip.
ALTER TABLE deliveries
  ADD COLUMN defer_reason text
  CHECK (defer_reason IN ('breaker_open', 'rate_limited', 'secret_unavailable'));

-- GET /v1/stats reads a tenant's attempts of the last 24 hours (tiles, chart, latency percentiles).
CREATE INDEX delivery_attempts_tenant_started_idx ON delivery_attempts (tenant_id, started_at DESC);

-- GET /v1/audit-log pages through a tenant's entries newest first, by id.
CREATE INDEX audit_log_tenant_id_idx ON audit_log (tenant_id, id DESC);

-- Down Migration

DROP INDEX audit_log_tenant_id_idx;
DROP INDEX delivery_attempts_tenant_started_idx;
ALTER TABLE deliveries DROP COLUMN defer_reason;
