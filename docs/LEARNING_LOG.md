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
