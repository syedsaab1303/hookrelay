# Learning log

"What I built and why", one short note per milestone.

## M0: Skeleton and infrastructure

- A pnpm monorepo: `apps/api`, `apps/worker`, `apps/mock-receiver` share `packages/core`.
- `core` has one config loader (zod validates every env var at startup, fails fast, never prints
  values), one JSON logger (pino, with redaction as a safety net), and factories for the Postgres
  pool, Redis client and Kafka client. Nothing else reads `process.env` or creates clients.
- The API is a Fastify app built by `buildApp(deps)`, so tests inject fake dependencies and call
  `app.inject()` without opening a port. `/healthz` = alive; `/readyz` = Postgres, Redis and Kafka
  reachable and topics present.
- `docker compose up -d --wait` starts Postgres 18, Redis 8, Kafka 4 (KRaft, single node) and
  Prometheus. Every service has a healthcheck, so `--wait` returns only when they are usable.
  Topics are created by an init script; auto-create is off.
- The whole schema from the spec is one plain-SQL migration (`pnpm migrate`).
- Quality gates: strict TypeScript, ESLint (type-aware), Prettier, Jest unit and integration tests,
  GitHub Actions CI (lint, typecheck, unit, build).
- Why it matters: every later milestone plugs into these seams instead of inventing its own.

## M1: Ingest, auth, outbox

- API keys: 256-bit random, shown once, stored as SHA-256, looked up by hash, revocable at once.
- RBAC: a capability table copied cell by cell from the spec; every /v1 route must declare one.
- Tenant isolation: tenant id only from the key; `TenantScope` binds it as `$1` and rejects unscoped
  SQL; other tenants' ids are 404.
- Endpoints: https-only URLs, `whsec_` signing secret shown once, stored AES-256-GCM (AAD = endpoint id).
- `POST /v1/events`: event + deliveries (fan-out by event type) + outbox rows in ONE transaction;
  Idempotency-Key via `INSERT ... ON CONFLICT DO NOTHING` (race-safe), 422 on reuse with another body.
- Outbox relay (worker): `FOR UPDATE SKIP LOCKED` batches -> Kafka with acks=all; a crash between
  publish and mark makes duplicates, never losses (tested). A temporary consumer logs and commits
  offsets manually.
- Why it matters: the dual-write problem is solved before any delivery code exists, so M2 can assume
  "every accepted event reaches Kafka at least once".

## M2: Delivery core and signing

- Worker consumer (`apps/worker/src/delivery-consumer.ts`): reads pointers from `deliveries.v1`, and
  commits the offset only after the attempt is recorded in PostgreSQL. Bad messages go to the DLQ topic;
  unexpected errors are redelivered, never skipped.
- One message (`process-message.ts`, BUILD_SPEC 5.2): load from Postgres, skip duplicates and stale
  rounds, park if paused, claim the lease, sign, POST, record. The skips make the consumer idempotent.
- `claimDelivery()` (lease: one atomic UPDATE + attempt insert in one transaction) and
  `sign()`/`verify()` (Standard Webhooks HMAC, constant-time compare, 5-minute tolerance), tests first.
- undici client: no redirects, connect + total timeouts, body read capped, 2 KB sanitised snippet.
- Mock receiver: verifies the raw body, dedupes by `webhook-id`, 11 failure modes, control page.
- e2e (`pnpm test:e2e`): real processes; a worker killed mid-delivery loses nothing: the lease
  expires, another worker redelivers, the receiver sees the same `webhook-id` twice and dedupes.
- Why it matters: this is the at-least-once contract end to end. Duplicates are possible by design;
  losses are not, and the stable `webhook-id` lets receivers make duplicates harmless.

## M3: Retries, DLQ, replay, reconciler

- Backoff with equal jitter (`backoff.ts`): `exp/2 + random(0, exp/2)`, capped, a budget per round,
  `Retry-After` honoured on 429/503. Seeded-RNG tests show the bounds for attempts 1 to 8.
- Retry schedule = one Redis sorted set (score = due time); a Lua script pops due ids atomically and
  the scheduler re-enqueues them through the outbox. Early duplicates are skipped (`not_due`).
- Out of attempts: `dead` + a DLQ outbox row in the same transaction. Replay (single and bulk) starts
  a new round with a fresh budget; history and `webhook-id` stay.
- Reconciler: expired leases, overdue retries (lost Redis entries), stale pending (lost Kafka
  messages), parked on active endpoints. Proof: flush Redis mid-retry, the delivery still arrives.
- Two real bugs: `LIMIT` inside `IN (SELECT ...)` was not a hard limit on a fresh database (fixed
  with CTEs); a re-claimed expired lease left the crashed attempt `in_flight` (now `lease_expired`).

## M4: Protection layer

- Token bucket in Lua on Redis's clock, shared by all workers; no token = deferral, not an attempt.
- Circuit breaker: closed, open (no calls, deferred), half-open with exactly one probe; cooldown
  doubles with jitter. Waits are relative, because the Redis VM clock was 615 ms behind.
- Redis down = fail open: PostgreSQL decides delivery; Redis only protects and schedules.
- SSRF guard: only public addresses (IPv4-in-IPv6 unpacked), checked at registration, before every
  delivery and in the socket's own lookup (DNS rebinding), redirects never followed.
- Secret rotation with an overlap window (two signatures), endpoint health, test events.
- Why it matters: a webhook platform calls URLs chosen by strangers, at volume. These are the
  controls that keep it from being turned into a weapon or from flattening a small customer.

## M5: React dashboard

- `web/`: React + Vite + TanStack Query + Tailwind. Screens: login (paste an API key), overview
  (tiles, attempts per minute, latest failures), endpoints (create, edit, pause/resume, test event,
  bulk replay, rotate secret), events (filters, send form), deliveries (attempt timeline with the
  wait before each attempt, "why delayed?"), dead letters (select + replay), settings (keys, audit).
- The one thing to explain: the server enforces every permission. `GET /v1/me` sends the role's
  capabilities and the UI hides buttons from them, but that only avoids offering a 403.
- New API for it: `/v1/stats`, `/v1/audit-log`, `capabilities` in `/v1/me`, `defer_reason`.
- A real bug surfaced: one delivery whose secret could not be decrypted was retried every second
  without committing, and blocked its whole Kafka partition. Now it is deferred (ADR-043).
- Same origin everywhere (Vite proxy in dev, nginx in compose), so there is no CORS to configure.

## M6: AI debugging agent

- Tool calling: the model only asks "call tool X with these arguments"; our loop checks the call, runs
  it with the caller's tenant, and sends the result back. Safety lives in that code, not in the prompt.
- Limits always end a run: model turns, wall time (the provider call is aborted), tokens, two retries.
  One running run per tenant is a database index, not a check in code.
- Propose, never execute: write tools only store a proposal; a human approves it, and it runs with the
  approver's role through the normal service functions (no confused deputy). Exactly once, idempotent.
- Prompt injection: receiver text is wrapped, escaped and called data; proposals are limited to the
  endpoint under investigation (a bug the evals found). Payloads never go to the model.
- Evidence check: a diagnosis may only cite ids that a tool really returned in this run.
- Evals: 17 seeded scenarios; scripted mode in CI tests the harness, live mode measures a model
  (claude-haiku-5-5: 16/17, then 17/17 after a general prompt fix; docs/EVALS.md).

## M7: Hardening, observability, docs

- Metrics: counters, gauges and histograms in Prometheus, with bounded labels only (no tenant or
  endpoint ids: one series per id would explode). Queue sizes are measured when Prometheus scrapes.
  Known label values start at 0, or `rate()` misses the first increase (a bug found live).
- Chaos scripts: break one thing on purpose (kill a worker, flush Redis, restart Kafka) and check the
  promises in the database afterwards: nothing lost, at most one success per delivery and round, no
  attempt left open. The receiver may still see a webhook-id twice; that is at-least-once delivery.
- The first chaos run found a real problem: the reconciler cannot tell a lost Kafka message from one
  still waiting in a long queue, so it re-enqueued waiting rows every grace period (17,095 copies for
  2,880 deliveries). Exponential backoff per row fixed it (ADR-056).
- Test infrastructure matters: every consumer group reads the whole shared topic, so old messages from
  earlier runs delayed later runs. Wait for lag 0 before measuring anything.
- Load test: k6 with an open-model (arrival-rate) executor, so a slow server cannot quietly lower its
  own load. Ingest (one PostgreSQL transaction) handled 200 events/s at p99 7 ms; delivery was the
  bottleneck at 30-63 per second, and which of the two depended on how endpoint keys spread over the
  workers.
- Measure the machine too: two runs were on battery and one was frozen by the laptop's standby. A
  result needs the commit, the power source and a check that nothing was suspended, and one run is
  not enough to quote.
