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
  (1 partition). Two listeners: `kafka:9092` for containers, `127.0.0.1:9094` for processes on the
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

### ADR-010: Local URLs use 127.0.0.1, host ports are configurable

- **Context:** on the owner's machine `localhost:5432` failed with `ECONNRESET`: Node resolved
  `localhost` to IPv6 `::1`, where WSL's port relay (`wslrelay`) was listening, not Docker. Another
  project's Redis also held host port 6379.
- **Choice:** every URL in `.env.example`, and Kafka's advertised host listener, use `127.0.0.1`.
  Host ports come from `*_HOST_PORT` variables in `.env` (Compose reads it), defaulting to the
  standard ports.

---

## M1: Ingest, auth, outbox

### ADR-011: API keys: random 256-bit tokens, stored as SHA-256, looked up by hash

- **Format:** `hr_live_` + 32 random bytes (base64url). Shown once on creation; the database keeps
  the SHA-256 hash and a display prefix (`hr_live_ab12cd34`).
- **Why SHA-256 and not bcrypt/argon2:** slow hashes protect low-entropy passwords against guessing.
  A 256-bit random key cannot be guessed, so a slow hash adds only latency (on every request) and
  rules out an indexed lookup. Same approach as GitHub and Stripe tokens.
- **Lookup:** `WHERE key_hash = $1` on the UNIQUE index, then a constant-time compare of the hashes
  as defence in depth. Unknown, malformed and revoked keys all get the same 401.
- **No cache:** every request reads the key row, so revocation takes effect on the next request.
  Cost: one indexed query per request. A short-TTL cache would save it but delay revocation.
- `last_used_at` is updated at most once a minute per key, fire-and-forget (never fails a request).
- **Differently when:** very high request rates: cache with a short TTL plus a revocation event.

### ADR-012: RBAC as a capability table, enforced by route config

- Roles are not a ladder (`ingest` can send but not read; `viewer` can read but not send), so
  `packages/core/src/rbac.ts` maps each capability to the roles that have it, cell for cell from
  BUILD_SPEC 6.3, with a unit test per cell.
- Every `/v1` route declares `config: { auth: '<capability>' | 'any' }`. An `onRoute` hook throws at
  startup if a `/v1` route forgets it, so "unprotected by accident" cannot ship.
- 401 = who are you? (no/invalid key). 403 = valid key, role not allowed, own tenant.

### ADR-013: Tenant isolation: branded TenantId + TenantScope, 404 across tenants

- `tenant_id` comes only from the authenticated key. `TenantId` is a branded type, so a plain string
  from a request body cannot be passed where a tenant id is expected.
- Handlers and services get a `TenantScope`, not the pool. `scope.query(sql, params)` always binds
  `$1` = tenant id and refuses SQL that does not mention `tenant_id` and `$1` (a seatbelt against
  forgetting the filter; the isolation tests are the proof).
- Another tenant's id matches no rows, so the API answers 404, never 403: a 403 would confirm that
  the id exists.
- Only two places query without a scope: the key lookup in `auth.ts` (the tenant is what it finds
  out) and tenant creation (seed).

### ADR-014: zod wired into Fastify directly (no fastify-type-provider-zod)

- `apps/api/src/zod.ts` (~50 lines) sets Fastify's validator compiler (`safeParse`, failures become
  400 `validation_error` naming the fields) and serializer compiler (`parse` then stringify).
- Response schemas are a security control: zod drops undeclared fields, so a column such as
  `key_hash` cannot reach a response even if a query selects it.
- Not using `fastify-type-provider-zod` 7: it pulls in `@fastify/swagger` as a peer we do not need,
  and the wiring is small enough to own and explain.

### ADR-015: Keyset (cursor) pagination with PostgreSQL's own timestamp text

- Lists are ordered `created_at DESC, id DESC`; the cursor is the last row's `(created_at, id)`.
  Faster than OFFSET on deep pages, and no skipped or repeated rows when new rows arrive.
- The cursor stores `created_at::text` (microseconds), not a JS Date (milliseconds): rounding to
  milliseconds would silently skip rows created within the same millisecond.

### ADR-016: Signing secrets encrypted at rest with AES-256-GCM

- **Context:** unlike API keys, signing secrets cannot be hashed: the worker needs the plaintext to
  compute HMAC signatures (M2). So they are encrypted, and the key lives outside the database.
- **Choice:** AES-256-GCM (authenticated: tampering makes decryption fail), a fresh 12-byte IV per
  encryption, stored as `iv | tag | ciphertext` in `endpoint_secrets.secret_enc`. The AAD is
  `endpoint_secret:<endpoint_id>`, so a ciphertext copied into another endpoint's row does not
  decrypt. Key: `SECRET_ENC_KEY` (32 bytes, base64), generated locally by `pnpm init:env`.
- **Trade-offs:** whoever has both the database and the env key can read the secrets. There is no
  key id in the stored bytes yet, so rotating `SECRET_ENC_KEY` means re-encrypting every row.
- **Differently when (production):** envelope encryption with a KMS (AWS KMS / GCP KMS / Vault): a
  per-row data key encrypted by a KMS master key, a key id stored with each row, audited key use.

### ADR-017: Strict request bodies

- Request bodies use `z.strictObject`: an unknown field is a 400, not silently dropped. A client that
  sends `tenant_id` (or a typo like `timeout` for `timeout_ms`) finds out immediately, and nothing a
  caller sends can be mistaken for trusted input.

### ADR-018: Endpoint URL rules now, IP checks in M4

- On create/update: https only; no username/password; at most 2048 characters; port 443 or 80.
  `SSRF_DEV_ALLOW_HOSTS` (empty by default, `127.0.0.1,localhost,mock-receiver` in `.env.example`)
  may use http and any port, for the mock receiver. The URL is stored normalised (`URL.href`).
- Not yet: resolving the host and blocking private, loopback and metadata addresses, at
  registration and again on every delivery (DNS can change). That is the SSRF guard (M4). Until it
  lands, `https://10.0.0.5/` passes registration, so between M2 (first real deliveries) and M4 the
  project must only run locally. The gap closes before any SSRF claim goes on the resume.
- Audit entries for endpoints record the host only, because a full URL can carry tokens.

### ADR-019: Ingest in one transaction: the transactional outbox

- **Context (dual-write problem):** accepting an event means writing to PostgreSQL _and_ telling
  Kafka. Two systems cannot commit together. Commit the DB first and the process dies before the
  Kafka publish: the event is saved but never delivered. Publish first and the DB commit fails: a
  delivery for an event that does not exist.
- **Options:** dual write (unsafe, see above); Kafka transactions (do not cover PostgreSQL); CDC
  with Debezium (robust, but another system to run); transactional outbox.
- **Choice:** `POST /v1/events` writes the event, one `deliveries` row per matching endpoint, and
  one `outbox` row per pending delivery, in **one** PostgreSQL transaction. The outbox row is the
  Kafka message. A relay (Part 1.4) publishes outbox rows later. All or nothing is proven by a test
  that makes the outbox insert fail and checks that no event or delivery was saved.
- **Trade-off:** extra latency before delivery (relay poll interval) and an outbox table to clean.
- **Differently when:** very high volume: CDC from the WAL instead of polling.

### ADR-020: Idempotency-Key with INSERT ... ON CONFLICT DO NOTHING

- "Look up the key, then insert" races: two concurrent retries both see nothing and both insert.
  Instead the INSERT itself is the check: `ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`.
  PostgreSQL makes the second insert wait for the first to commit, then inserts nothing; we then read
  the earlier event. Test: five parallel requests with one key create exactly one event.
- Same key + same body: `200`, the original `{event_id, deliveries}`, header `Idempotent-Replay: true`.
  Same key + different body: `422 idempotency_key_reuse`.
- "Same body" compares SHA-256 of canonical JSON (sorted keys), so a client whose JSON library orders
  keys differently is not punished.
- Keys are scoped per tenant and kept forever (they live on the event row). Stripe expires them after
  24 h; we could add that with a cleanup job if the table grew large.

### ADR-021: Fan-out in SQL; the Kafka message is a pointer

- Fan-out is one `INSERT ... SELECT` over the tenant's endpoints, matching
  `'*' = ANY(event_types) OR type = ANY(event_types)`. Paused endpoints get `parked` deliveries and
  no outbox row (released on resume, M3).
- The message is `{delivery_id, tenant_id, endpoint_id, round, reason}` (`deliveryMessageSchema`),
  never the payload. The worker reads the truth from PostgreSQL, so a lost or duplicated message
  cannot corrupt data. Message key = `endpoint_id`: one endpoint's first attempts share a partition.
- Request bodies are capped at 256 KB (413 above). Lists never include payloads; the detail does.
- Note for M2: `jsonb` does not keep key order, so the delivered body is the stored JSON
  re-serialised once. We sign exactly the bytes we send.

### ADR-022: Outbox relay with FOR UPDATE SKIP LOCKED

- Each batch is one transaction:
  `SELECT ... WHERE published_at IS NULL ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED`, publish to
  Kafka and wait for acks, `UPDATE ... SET published_at = now()`, COMMIT. Rows another relay holds are skipped, not waited for, so any number of workers can run
  the loop without leader election.
- **Crash between publish and mark:** the transaction rolls back and the rows are published again:
  duplicates, never loss (integration test: crash after publish, then every message is in Kafka
  exactly twice). Consumers must therefore be idempotent (M2).
- Producer: `acks: -1` (all) and `idempotent: true`. Idempotence only removes duplicates from the
  producer's own retries, not from a relay that crashed and re-sent; that is still the consumer's job.
- The DB transaction stays open during the Kafka round-trip (milliseconds). That holds a connection
  and row locks briefly; acceptable at this scale.
- Published rows older than 24 h are deleted once a minute, at most 1000 per run.
- **Differently when:** high volume or strict latency: CDC (Debezium) reading the WAL instead of polling.

### ADR-023: Integration tests get their own database; CI uses a throwaway stack

- Found the hard way: a `pnpm dev` worker relaying the same outbox as a test made the SKIP LOCKED test
  fail (the dev worker took the rows during the test). Locally, integration tests now use
  `TEST_DATABASE_URL` (`hookrelay_test`, created and migrated by `pnpm test:integration`), so they never
  share rows with a running dev worker or clutter dev data. Relay tests also use a private Kafka topic.
- CI starts `docker-compose.test.yml` (own project name and ports, Postgres on tmpfs) and runs
  `pnpm test:integration` against it with a per-run random `SECRET_ENC_KEY`.

---

## Open questions for the owner

- None blocking.
