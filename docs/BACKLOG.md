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
  Probable cause found on 2026-11-30 (not proven): old messages on the shared topic that the suite's
  group had to skip first (docs/CHAOS.md finding 2); the suites now wait for lag 0.
- Evals: keep the model's text of failed live runs in `evals/results/` too (guardrail details are kept
  since 2026-11-30; the model's own words still had to be reproduced with extra runs).
- Evals: several live runs per scenario and a pass rate per scenario, once the budget allows; one or
  two samples are not a reliability number.
- Metrics: a Redis set of open breakers kept by the breaker scripts, so `hookrelay_breakers_open` is
  one `SCARD` instead of one `HMGET` per endpoint (ADR-055), once there are many endpoints.
- Metrics: Alertmanager (routing, silences) and a Grafana dashboard (BUILD_SPEC 13 cut list).
- Reconciler: skip rule 3 (stale pending) for partitions whose consumer group lag shows the message is
  still queued. Even with the backoff (ADR-056) kill-worker made 314 copies for 300 deliveries.
- Worker: after a crash, takeover took about 36 s instead of the 10 s session timeout (docs/CHAOS.md
  finding 4). Measure the Confluent client's fetch batch and rebalance behaviour, then tune it.
- A Kafka topic per e2e or chaos run (a topic name in the worker config), so runs never have to skip
  each other's old messages.
- Delivery throughput (docs/PERF.md): a worker's partitions advanced together (one shared message cache
  in the Kafka client), so throughput depended on how endpoint keys spread over the workers (33 vs 63
  per second). Try more partitions, `eachBatch` or per-partition queues, then measure again.
- Ingest under overload: when the API's database pool (10 connections) is exhausted for 5 s, answer
  `503` with `Retry-After` instead of `500`. Load test run 2 (on battery) had 68 failed requests at
  200/s; their status was not recorded then (it is now).
- Load test: a soak run (an hour or more) for memory, table growth and vacuum; a step with slow and
  failing receivers (retries, breakers); fan-out to several endpoints per event.
- Dependencies: drop the `glob` and `minimatch` overrides in `pnpm-workspace.yaml` once Jest
  (`test-exclude`, `@jest/reporters`) and typescript-eslint depend on fixed versions themselves.
- Deployment: build images in CI and push them to a registry, so a small server pulls instead of
  building; a nightly `pg_dump` to object storage; a small "demo traffic" job that sends an event every
  few seconds (some to a failing hook) so the public dashboard is never empty.
