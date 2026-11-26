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
