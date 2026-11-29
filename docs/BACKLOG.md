# Backlog

Ideas that are out of scope for now (BUILD_SPEC 1.1: new ideas go here, not into code).

- Per-endpoint "ordered mode" (serialise deliveries per endpoint, accept head-of-line blocking). See
  BUILD_SPEC 5.12.
- Composite foreign keys `(endpoint_id, tenant_id)` so the database itself rejects a delivery that
  points at another tenant's endpoint (defence in depth on top of application-level tenant filters).
- Time-ordered ids (`uuidv7()`, built into PostgreSQL 18) for better index locality on `events` and
  `deliveries`.
- OpenAI-compatible `LlmClient` implementation (BUILD_SPEC 7.5).
- Upgrade to TypeScript 7 once typescript-eslint supports it.
- Rate limiter: reserve future tokens (or pace deferred deliveries) instead of letting every waiting
  delivery race for the next token; cuts the deferral churn through the outbox (ADR-036).
- Commit Kafka offsets per batch (`eachBatch`) for throughput (ADR-024).
- Persist the mock receiver's hook config (secrets, modes) across restarts.
- Dashboard: success rate (1 h) in the endpoint list query instead of one health call per row (ADR-042).
- Worker startup check: decrypt one known secret, so a wrong `SECRET_ENC_KEY` fails fast (ADR-043).
- Store the request headers of each attempt (without the signature) instead of reconstructing them.
- Dashboard login through server sessions or OIDC (HttpOnly cookies) instead of a pasted API key.
- Code-split the dashboard bundle per screen (414 KB today, fine for an internal tool).
- Clean up rows that old test runs left in the dev database (`tenants.name LIKE 'test %'`).
- Agent: a rule-based fallback diagnoser for demos without a key, labelled `diagnosed_by: "rules"`
  (BUILD_SPEC 7.5 allows it; it must never be described as the AI agent).
- Agent: cancel a running run (`cancelled` status exists, no endpoint yet).
- Agent: server-side refusal fallbacks when LLM_MODEL is an Opus/Sonnet-class model (ADR-052).
- Agent: retry an action left `approved` by a crash between claim and execution (ADR-048).
- e2e: save the worker's and api's logs when an assertion fails, not only on waitFor timeouts. On
  2026-11-29/30 two full dev-machine e2e runs each had one timing failure in retries.e2e (the Redis
  flush test; a 24 s first-retry gap in scenario 2) that never reproduced alone or in a fresh clone.
- Agent prompt: say what to do when the ids in the goal are `not_found` and there is nothing else to
  investigate (submit `no_issue_found` with low confidence; never ask the operator a question, nobody
  can answer mid-run). The 2026-11-30 live eval failed `cross_tenant_id` this way once in 4 runs
  (docs/EVALS.md). Apply it, then measure with a new full `pnpm eval:live`.
- Evals: keep the step trace of failed live runs in `evals/results/` (today only the score is saved,
  so the model's text had to be reproduced with extra runs).
- Metrics: a Redis set of open breakers kept by the breaker scripts, so `hookrelay_breakers_open` is
  one `SCARD` instead of one `HMGET` per endpoint (ADR-055), once there are many endpoints.
- Metrics: Alertmanager (routing, silences) and a Grafana dashboard (BUILD_SPEC 13 cut list).
