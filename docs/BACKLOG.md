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
