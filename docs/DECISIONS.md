# Architecture decisions

Short ADRs for every choice an interviewer could challenge. Format: context, options, choice,
trade-offs, and when I would choose differently. Newest milestone at the bottom.

---

## M0: Skeleton and infrastructure

### ADR-001: pnpm workspaces monorepo

- **Context:** api, worker, mock-receiver and (later) web share config, types, signing and Redis
  scripts. The interviewer should see all of it in one repo.
- **Options:** separate repos; npm/yarn workspaces; pnpm workspaces; Nx/Turborepo on top.
- **Choice:** pnpm 12 workspaces, no build orchestrator. `packages/core` holds shared code; apps
  import it as `@hookrelay/core` (`workspace:*`).
- **Supply-chain settings** (`pnpm-workspace.yaml`): dependency install scripts are denied unless
  listed in `allowBuilds` (only the Kafka client, SWC and esbuild, which need native binaries), and
  `minimumReleaseAge: 10080` means pnpm never resolves a version published less than 7 days ago.
- **Trade-offs:** pnpm's strict `node_modules` (no phantom dependencies) means every package must
  declare what it imports. That is a feature, but it surprises tools that assume a flat layout.
- **Differently when:** many packages with slow builds would justify Turborepo/Nx caching.

### ADR-002: CommonJS output and "source" export condition for workspace packages

- **Context:** Jest's ESM support is still behind a Node flag; most of our dependencies (Fastify,
  pg, ioredis, pino, the Kafka client) are CommonJS anyway.
- **Choice:** all backend packages are `"type": "commonjs"` and compile with
  `module: NodeNext`. `@hookrelay/core`'s `package.json` exports three conditions:
  - `@hookrelay/source` → `src/index.ts`, used by `tsc --noEmit`, Jest and `tsx` in dev, so no build
    step is needed while developing or testing;
  - `types` / `default` → `dist/`, used by production builds (`node dist/index.js`).
    zod uses the same pattern (`@zod/source`).
- **Trade-offs:** a few dependencies are ESM-only. In Jest they are compiled to CommonJS by SWC via an
  explicit allowlist (`ESM_ONLY_DEPS` in `jest.config.js`; today only `cookie`, used by Fastify's
  `inject()`). The alternative, `--experimental-vm-modules`, is still experimental.
- **Differently when:** Jest's native ESM becomes stable, or if I used Vitest for the backend too.

### ADR-003: TypeScript 6.0, not 7.0

- **Context:** TypeScript 7 (the native Go compiler) is out, but `typescript-eslint` 8.72 supports
  only `typescript >=4.8.4 <6.1.0`.
- **Choice:** TypeScript 6.0.3 with `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`.
- **Differently when:** typescript-eslint supports 7.x; then upgrade for much faster typechecks.

### ADR-004: Jest with SWC; unit and integration tests split by filename

- **Choice:** Jest 30 (as the spec requires) with `@swc/jest` to strip types (fast, no type
  checking; `pnpm typecheck` does that). `*.test.ts` = unit (no Docker), `*.int.test.ts` =
  integration (real Postgres/Redis/Kafka). One `jest.config.js` with two projects selected by
  `--selectProjects`. Tests import `describe/it/expect` from `@jest/globals` explicitly, not globals.
- **Differently when:** `ts-jest` if I wanted tests to fail on type errors without a separate step.

### ADR-005: Plain SQL migrations with node-pg-migrate

- **Choice:** `node-pg-migrate` 9 runs `.sql` files from `infra/migrations` (`-- Up Migration` /
  `-- Down Migration` sections). `scripts/migrate.mjs` runs all pending migrations in one transaction
  and checks their order. No ORM: every query in the app is visible SQL.
- **Schema changes vs BUILD_SPEC 6.1** (indexes only, no column changes):
  - `api_keys (tenant_id)`, `endpoint_secrets (endpoint_id)`, `agent_actions (run_id)`: PostgreSQL
    does not index foreign keys automatically, and these are looked up by those columns.
  - `audit_log (tenant_id, created_at DESC)`, `agent_runs (tenant_id, started_at DESC)`: tenant
    list pages sorted by time.
  - `outbox (published_at) WHERE published_at IS NOT NULL`: the 24 h cleanup job.
  - `UNIQUE (run_id, idx)` on `agent_steps`: a run cannot have two steps at the same position.

### ADR-006: Kafka in dev: apache/kafka 4.3.2, KRaft, single node, explicit topics

- **Choice:** one container that is both broker and controller (KRaft, no ZooKeeper).
  `auto.create.topics.enable=false`; a one-shot `kafka-init` container runs
  `infra/kafka/init-topics.sh` to create `deliveries.v1` (6 partitions) and `deliveries.dlq.v1`
  (1 partition). Two listeners: `kafka:9092` for containers, `localhost:9094` for processes on the
  host. No volume: Kafka data is disposable in dev because PostgreSQL is the source of truth and the
  reconciler (M3) re-enqueues anything lost.
- **Trade-offs:** replication factor 1 means no fault tolerance. Fine for a laptop demo only.
- **Differently when:** production: 3+ brokers, replication factor 3, `min.insync.replicas=2`.

### ADR-007: Version policy

- **npm packages:** exact versions (`pnpm add -E`), checked against the registry on 2026-11-26,
  each at least ~2 weeks old. Kafka client `@confluentinc/kafka-javascript` 1.11.0 ships prebuilt
  binaries for Node 24 (ABI 137) on Linux glibc/musl, macOS and Windows x64, but none for Node 25+,
  which is why we stay on Node 24 LTS.
- **Images:** a mature major/minor at its latest patch: `postgres:18.7-alpine` (19.0 was 3 days
  old), `redis:8.10.3-alpine`, `apache/kafka:4.3.2`, `prom/prometheus:v3.15.1`.
- **Redis license note:** Redis 8 is tri-licensed (RSALv2 / SSPLv1 / AGPLv3). Running it unmodified
  for this project is fine. Valkey is the drop-in BSD alternative if that ever matters.

### ADR-008: Liveness vs readiness

- `/healthz` never touches dependencies (so a database outage does not get healthy API processes
  restarted). `/readyz` checks PostgreSQL (`SELECT 1`), Redis (`PING`) and Kafka (metadata + both
  topics exist), in parallel, each with a timeout (default 2 s).
- `/readyz` is unauthenticated, so it returns only `ok`/`fail` per dependency. Error details go to
  the logs.

### ADR-009: Request ids

- Each request gets a `request_id` that appears in every log line and in error bodies, and is echoed
  in the `x-request-id` header. An incoming `x-request-id` is reused only if it matches
  `^[A-Za-z0-9._-]{1,64}$`; otherwise a UUID is generated (no log injection through the header).

---

## Open questions for the owner

- None blocking. The repo lives in `hookrelay/` inside the interview-prep folder; it becomes the
  GitHub repo `hookrelay` when you push it.
