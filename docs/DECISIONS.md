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
  project must only run locally. The gap closes before any SSRF claim goes on the resume. **Closed in M4 (ADR-039).**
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

## M2: Delivery core and signing

### ADR-024: The delivery consumer: commit after the database, never before

- **Context:** the worker reads pointer messages from `deliveries.v1` and must never lose one, even if
  it crashes at any line.
- **Choice:** auto-commit off. For each message, in order (BUILD_SPEC 5.2): parse (invalid: copied
  to `deliveries.dlq.v1` with an `x-error` header, then committed, so one bad message cannot block a
  partition); load the delivery from PostgreSQL; skip it if not found, delivered, dead or from an older
  round; park it if the endpoint is paused; claim the lease; sign and POST; record the attempt and the
  new status in one transaction; **then** commit the offset (offset + 1).
- **Unexpected errors** (database down, a bug) are not committed. The handler waits 1 s and rethrows;
  the Confluent client then seeks back to the same offset, so the message is redelivered, never skipped.
- `partitionsConsumedConcurrently` = `CONSUMER_CONCURRENCY` (default 6): partitions in parallel, one
  message at a time within a partition.
- Secrets and the event are loaded **before** the claim: a configuration problem (no active secret,
  wrong `SECRET_ENC_KEY`) fails the message without burning one of the customer's attempts.
- **Trade-off:** a slow endpoint holds up the other messages of its partition (head-of-line
  blocking) until its timeout. Retries leave the partition (M3), which bounds this.
- **Differently when:** very high throughput: commit per batch (`eachBatch`) instead of per message.

### ADR-025: Lease claim: one atomic UPDATE, attempt row in the same transaction

- The claim is the single `UPDATE ... WHERE status IN ('pending','retrying') OR (status='in_flight'
AND lease_expires_at < now()) RETURNING ...` from BUILD_SPEC 5.3, plus the `delivery_attempts`
  insert in the same transaction (`UNIQUE (delivery_id, attempt_no)` is the second safety net).
  One statement, not "SELECT then UPDATE": PostgreSQL locks the row,
  and a second worker's UPDATE re-checks the WHERE after the first commits and matches nothing.
- The lease uses the database clock (`now()`), so worker clocks do not matter.
- **Lease 60 s, HTTP timeout at most lease minus 1 s:** the worker caps every call at
  `min(endpoint.timeout_ms, LEASE_MS - 1000)`, so a healthy worker never loses its own lease mid-call.
- **Finishing is guarded by ownership:** the delivery is updated only `WHERE status='in_flight' AND
lease_owner = <this worker>`. If our lease expired and another worker took over, our late result is
  still recorded on OUR attempt row but does not overwrite the new owner's state (`leaseLost`, tested).
- A crashed worker's attempt stays `in_flight`; the reconciler (M3) marks it `lease_expired` and
  counts it, which also stops a poison payload from crashing workers forever.

### ADR-026: Standard Webhooks signing, and how the test vectors were made

- Headers on every attempt: `webhook-id` = `msg_<event_id>` (stable across retries and replays: the
  receiver's dedupe key), `webhook-timestamp` (Unix seconds, fresh per attempt), `webhook-signature`
  (`v1,` + base64 HMAC-SHA256 over `id.timestamp.body`; the key is the base64-decoded part of
  `whsec_...`; one entry per active secret, space-separated), plus `content-type`,
  `user-agent: HookRelay/1.0`, `x-hookrelay-delivery-id` and `x-hookrelay-attempt`.
- **Body:** `{"type", "timestamp" (event time, ISO 8601), "data" (the payload)}`, the shape the
  Standard Webhooks spec recommends. It is serialised once per attempt; those exact bytes are signed
  and sent. The stored `jsonb` does not keep the producer's key order (ADR-021); that is fine because
  we sign what we send, and receivers verify the raw bytes they receive.
- **Known-answer vectors:** BUILD_SPEC 5.5 suggests computing them with the official library in a
  one-off script. Running a downloaded library was not allowed in the environment where M2 was built,
  so the vectors were computed with a plain `node:crypto` HMAC in a one-off script outside the repo,
  which first reproduced the reference vector published by the Standard Webhooks project
  (`v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=`) exactly. That vector is also a test case, so
  `sign()` is checked against an outside value, not only against our own computation.
- `verify()` checks the timestamp first (5 minutes either way: replay protection), then compares every
  `v1` entry in constant time (`timingSafeEqual` after a length check, so a garbage signature gives a
  clean `invalid_signature`, not an exception).

### ADR-027: Delivery HTTP client: undici 8, no redirects, everything bounded

- `undici` 8.12.4 (needs Node 22.19+). One `Agent` per worker: connect timeout
  `DELIVERY_CONNECT_TIMEOUT_MS` (5 s), plus one total timeout per attempt (`AbortSignal.timeout`, also
  passed as the headers and body timeouts).
- **No redirects:** undici follows them only with a redirect interceptor, which we never add. A 3xx is
  a failed attempt (a redirect could point at an internal address; tested: the target is never hit).
- At most `DELIVERY_MAX_RESPONSE_BYTES` (16 KB) of the body are read, then the stream is destroyed;
  at most 2 KB without control characters is stored as `response_snippet` (`sanitizeSnippet` in core,
  which the agent reuses in M6). Request payloads are never stored in attempts.
- Outcomes: 2xx `success`; any other status `http_error`; connect, headers, body or total timeout
  `timeout`; everything else `network_error` with the error code (`ECONNREFUSED`, `ENOTFOUND`, TLS
  codes) as `error_class`. `Retry-After` is passed through for M3.
- M4 plugs the SSRF guard into the agent as `connect.lookup` (validating the address actually used).

### ADR-028: M2 failure path: `retrying` without a schedule yet

- A failed attempt is recorded and the delivery moves to `retrying` with `last_status_code` and a
  metadata-only `last_error` (`http_503`, `network_error: ECONNREFUSED`). M2 has no backoff:
  `next_attempt_at` stays NULL and nothing re-enqueues it. M3 adds backoff with jitter, the Redis ZSET,
  `dead` + DLQ, and the reconciler that picks such rows up.

### ADR-029: Mock receiver: reference verifier, dedupe means "processed", in-memory test tool

- `POST /hook/:name` keeps the body as a string (its own Fastify scope with a string parser), because
  the signature covers the exact bytes. Order: verify (failure: 400 `invalid signature`; a hook with no
  secret configured is not checked and records `no_secret`), dedupe, then the hook's mode.
- **Dedupe:** a `webhook-id` counts as processed only once we answered 2xx. A retry after a failure is
  processed normally; a copy of a processed id gets `200 {"duplicate": true}` and is flagged. This is
  the behaviour `RECEIVER_GUIDE.md` asks of real receivers.
- Modes per hook (BUILD_SPEC 8.3) through a control API and a plain-HTML control page. State is in
  memory (last 200 requests, up to 10 000 remembered ids per hook). The control API has no auth: it is
  a test tool and binds to 127.0.0.1.
- `pnpm seed` gives each demo hook its signing secret through the control API when the receiver is
  running (best effort), like a customer pasting the secret into their server's config.

### ADR-030: End-to-end tests with real processes on their own database

- `pnpm test:e2e` (package `e2e/`) starts the real api, mock-receiver and worker processes
  (`node --import tsx`, no watcher, so a test can SIGKILL a worker exactly like a crash) against the
  running compose stack. Each test file drops and recreates the database `hookrelay_e2e`, so an e2e
  worker never picks up (and sends!) deliveries left in the dev or integration-test databases, whose
  endpoints point at made-up URLs.
- A fresh consumer group per test file reads `deliveries.v1` from the beginning; messages that belong
  to other databases find no row and are skipped.
- The crash test uses a 4 s lease and a 10 s session timeout, so it takes about 20 s, not minutes.
- CI runs it in the integration job, after the integration tests.

---

## M3: Retries, DLQ, replay, reconciler

### ADR-031: Exponential backoff with equal jitter, a budget per round

- `delay(n) = exp/2 + random(0, exp/2)` with `exp = min(cap, base * 2^(n-1))`, `n` = retry number in
  the current round (BUILD_SPEC 5.4). Defaults 5 s / 1 h / 8 attempts; demo profile 1 s / 20 s / 6
  (`RETRY_BASE_MS`, `RETRY_CAP_MS`, `RETRY_MAX_ATTEMPTS`). The RNG is injectable; tests use a seeded one.
- **Why equal jitter:** full jitter (`random(0, exp)`) spreads a thundering herd best but can retry
  almost immediately; equal jitter keeps at least half the backoff and still spreads the herd over
  `exp/2`. Decorrelated jitter needs the previous delay as state; not worth it here.
- `Retry-After` (429/503 only, seconds or HTTP date) wins when it is longer, capped at `cap`.
- The budget is per **round** (`round_attempts`): a replay starts a new round with a fresh budget,
  while `attempt_count` and the attempt history keep growing (BUILD_SPEC 5.11).

### ADR-032: The retry schedule is a Redis sorted set, popped atomically, re-enqueued via the outbox

- Failure: `retrying` + `next_attempt_at` in PostgreSQL (one transaction with the attempt), then
  `ZADD retry:schedule <due ms> <delivery id>` after the commit. ZADD of an existing member moves it.
- Scheduler loop (every `SCHEDULER_POLL_MS`, 500 ms): one Lua script does `ZRANGEBYSCORE -inf now
LIMIT 0 n` + `ZREM` and returns the ids. Two separate commands would let two schedulers read the same
  ids before either removes them. The ids go back to Kafka **through the outbox** (`reason: retry`),
  only if the row is still `retrying`.
- A crash after the pop and before the outbox insert loses nothing: the row is `retrying` and becomes
  overdue; the reconciler re-enqueues it (ADR-034). Redis only schedules, it never decides.
- **`not_due` skip:** a worker skips a `retrying` delivery whose `next_attempt_at` is more than 1 s in
  the future. Without it, an early duplicate message (reconciler + scheduler, or a replayed Kafka
  message) would retry before the backoff ended.

### ADR-033: Dead letters and replay

- When the round's last attempt fails: `dead` + `dead_at`, and an outbox row for `deliveries.dlq.v1`
  **in the same transaction**, so "dead" and "on the DLQ topic" cannot disagree. The DLQ record is
  metadata only (ids, round, attempt count, last status, last error), never the payload.
- The DLQ list in the API is `GET /v1/deliveries?status=dead`.
- `POST /v1/deliveries/:id/replay` (operator+): dead only, else 409 `not_dead`. Status `pending`,
  `round + 1`, `round_attempts = 0`, outbox `reason: replay`, audit `delivery.replay`. The
  `webhook-id` stays the same, so receivers can dedupe a replay too.
- `POST /v1/endpoints/:id/replay` `{max}` (default 100, hard cap 1000): oldest dead first, audited
  with the count.

### ADR-034: The reconciler, and a LIMIT bug it surfaced

- Every `RECONCILER_INTERVAL_MS` (15 s), in bounded batches, all with `FOR UPDATE SKIP LOCKED` so any
  number of workers can run it: (1) `in_flight` with an expired lease: attempt `lease_expired` (it
  counts), then `retrying` with backoff or `dead`; (2) `retrying` overdue by more than 30 s, or with
  no `next_attempt_at` at all (rows from M2): re-enqueue (`reason: reconcile`) and move
  `next_attempt_at` to now so the next run does not enqueue it again; (3) `pending` untouched for 2 min:
  re-enqueue; (4) `parked` on an active endpoint: release.
- **Bug 1 (found by the CI-like run):** `UPDATE ... WHERE id IN (SELECT ... LIMIT n FOR UPDATE SKIP
LOCKED)` replayed 3 rows with `max = 2`, but only on a fresh database. Without table statistics the
  planner picked a plan that evaluated the subquery more than once, so `LIMIT` was not a hard limit.
  Every batch now picks its rows in a CTE (`WITH picked AS (SELECT ... LIMIT n FOR UPDATE SKIP LOCKED)
UPDATE ... FROM picked`), which PostgreSQL evaluates once.
- **Gap closed:** when a worker re-claims an expired lease directly (the uncommitted Kafka message
  came back before the reconciler ran), the claim itself closes the crashed attempt as
  `lease_expired` in the same transaction. Before that it stayed `in_flight` forever.

### ADR-035: Pause, parked and resume

- Pause = one UPDATE on the endpoint (audited). New deliveries are created `parked`; pending and
  retrying ones are parked by the worker when their message arrives (lazy, BUILD_SPEC 5.10).
- Resume releases up to 1000 parked deliveries in the same transaction (`reason: release`); the
  reconciler's rule 4 releases the rest.

---

## M4: Protection layer

### ADR-036: Per-endpoint token bucket in Lua, deferral without an attempt

- `rl:<endpoint_id>` hash (`tokens`, `ts`). One Lua script refills by elapsed time using Redis
  `TIME` (worker clocks do not matter), takes one token or returns the wait. `rate_limit_per_sec`
  and `rate_limit_burst` come from the endpoint.
- No token = **deferral**: `retrying` + `next_attempt_at` + ZADD, attempt counters untouched. A token
  taken by a worker that then loses the claim is wasted (accepted, BUILD_SPEC 5.2).
- **Honest nuance 1:** the Kafka key is `endpoint_id`, so one endpoint's messages share a partition
  and usually one worker. The shared bucket matters when the partition moves (rebalance, seen in the
  e2e run: both workers delivered for the same endpoint) and is proven directly by an integration test
  in which two workers process one endpoint's deliveries at the same time.
- **Honest nuance 2:** the bucket limits when attempts START. Arrival times at the receiver jitter by
  the signing + network time, so a receiver counting single seconds can see a few more than
  `burst + rate`. The e2e test checks the bound on claim times (Postgres clock) and the receiver's
  average rate.
- **Trade-off:** many deferred deliveries wake up for the same next token and most are deferred again
  (churn through the outbox). Fine at this scale; backlog: reserve future tokens instead.

### ADR-037: Circuit breaker with exactly one half-open probe, relative times

- `cb:<endpoint_id>` hash: state, consecutive failures, re-open count, `open_until`, `probe_until`.
  `BREAKER_FAILURE_THRESHOLD` (5) consecutive failed attempts open it; the cooldown starts at
  `BREAKER_COOLDOWN_MS` (30 s), doubles on each re-open up to `BREAKER_MAX_COOLDOWN_MS` (10 min), plus
  up to 10 % jitter so many breakers do not reopen together.
- After the cooldown the ALLOW script hands out a single probe ticket (`probe_until` = now + lease);
  everyone else is deferred about 1 s. Probe success deletes the hash (closed, history forgotten);
  probe failure re-opens with a longer cooldown. If the prober dies, the ticket expires and the next
  caller probes.
- `ssrf_blocked` attempts do not move the breaker (they say nothing about the receiver's health).
- **Bug 2 (clock skew):** the scripts first returned absolute Redis timestamps (`open_until`) and the
  worker compared them with its own clock. Docker Desktop's VM clock ran ~615 ms behind Windows here,
  so workers came back early and were deferred again. The scripts now return relative waits ("retry in
  N ms"), which are right on any clock.
- State is exposed in `GET /v1/endpoints`, `GET /v1/endpoints/:id` (`breaker_state`) and
  `GET /v1/endpoints/:id/health`; `unknown` when Redis cannot be asked.

### ADR-038: Redis down = fail open

- If a breaker, rate-limit or schedule call to Redis fails, the worker delivers anyway, logs
  `redis unavailable: failing open` and reports the component (`onFailOpen`; since M7 the metric
  `hookrelay_redis_fail_open_total` and the `HookRelayRedisFailOpen` alert).
- **Why:** PostgreSQL decides what is delivered; Redis only protects and schedules. Failing closed
  would turn a Redis outage into a delivery outage for every customer. **Cost:** while Redis is down,
  endpoints are not rate-limited and dead endpoints are not shielded. Retries scheduled during the
  outage are recovered by the reconciler from PostgreSQL.
- **Differently when:** receivers with strict contractual rate limits: fail closed for those endpoints.

### ADR-039: SSRF guard: public addresses only, checked three times

- **Classifier** (`packages/core/src/ip-classifier.ts`, table-driven tests): IPv4 private, loopback,
  link-local (cloud metadata), CGNAT, documentation, benchmarking, multicast, reserved; IPv6 only
  global unicast `2000::/3` minus documentation and Teredo; IPv4 inside IPv6 (mapped `::ffff:`,
  compatible `::a.b.c.d`, NAT64 `64:ff9b::`, 6to4 `2002::`) is judged by the IPv4 inside.
- **1. Registration** (API create/update): static URL rules, then resolve the host and reject if ANY
  address is blocked (one public + one private address is still blocked). Unresolvable names are
  rejected too. The WHATWG URL parser already turns `2130706433` or `0x7f.1` into `127.0.0.1`.
- **2. Before every delivery** (worker): the same check, because DNS can change after registration.
  Blocked = attempt `ssrf_blocked` without any network call (counts as a failed attempt). A name that
  does not resolve is `network_error` / `ENOTFOUND` (a DNS failure, not an attack).
- **3. At connect time:** undici's `connect.lookup` is a guarded lookup that resolves, refuses blocked
  addresses and hands the socket exactly the addresses it checked. That closes DNS rebinding (public
  when checked, `127.0.0.1` a moment later); tested with a fake resolver that changes its answer.
- Redirects are never followed (ADR-027), so a 302 to an internal address is just a failed attempt.
- `SSRF_DEV_ALLOW_HOSTS` (empty by default) skips the IP check for named dev hosts such as the mock
  receiver on `127.0.0.1`. This closes the gap noted in ADR-018.

### ADR-040: Signing secret rotation with an overlap window

- `POST /v1/endpoints/:id/rotate-secret` (admin only, audited) `{overlap_seconds}` (default 24 h, max
  7 days): active secrets get `expires_at = now + overlap`, a new current secret is created and
  returned once. During the overlap every delivery carries one signature per active secret, so the
  customer can switch at their own pace. `overlap_seconds: 0` retires the old secret at once.

### ADR-041: Test isolation for Redis and for the e2e consumer group

- `REDIS_KEY_PREFIX` (empty by default) is applied by ioredis to every key, including the KEYS of Lua
  scripts (verified). Integration tests and every e2e run use their own prefix, so they never touch
  the dev schedule, buckets or breakers, and "flush Redis" in a test deletes only its own keys.
- e2e consumer groups are stable per test file, so a run only reads messages produced since the last
  run (a fresh group would re-read days of topic history). Because Windows cannot stop a child process
  gracefully, the previous run's workers stay group members until their session times out; the harness
  waits until the group is empty before starting new workers.
- `POST /v1/endpoints/:id/test` sends `hookrelay.test` to that endpoint only (no fan-out).

---

## M5: React dashboard

### ADR-042: What the API added for the dashboard

- `GET /v1/stats` (viewer+): events in 24 h, deliveries by status, finished attempts and success
  rate (24 h), attempt latency p50/p95/p99 (`percentile_cont`, 24 h), endpoints by breaker state,
  60 one-minute buckets (`generate_series`, so empty minutes are zeros) and the 10 newest failures.
  Every query is tenant-scoped; windows use the database clock. New index
  `delivery_attempts (tenant_id, started_at DESC)`.
- `GET /v1/audit-log` (admin): newest first, keyset on the bigserial id (opaque base64url cursor,
  forged cursor = 400). New index `audit_log (tenant_id, id DESC)`.
- `GET /v1/me` now also returns `capabilities` (`capabilitiesOf(role)` from the RBAC table). The UI
  shows or hides buttons from that list, so the role table exists once, on the server.
- **Types only, from one place:** `@hookrelay/core` exports a `./schemas` subpath (zod schemas + rbac,
  no Node code). `web/` imports it with `import type` only; an ESLint rule rejects value imports, and
  a build check found no backend code in the bundle.
- **Trade-off:** the endpoint list asks `/health` once per row for the success rate (N+1, fine for a
  demo tenant). Backlog: add the rate to the list query.

### ADR-043: `defer_reason`, and a poison message that blocked a Kafka partition (bug found in M5)

- **Column:** `deliveries.defer_reason` (`breaker_open`, `rate_limited`, `secret_unavailable`), set
  by a deferral, cleared by the next lease claim (`defer_reason = NULL` in the claim UPDATE). It
  powers the "why delayed?" chip: deferred (no attempt used) vs backing off after a failed attempt.
- **Bug:** testing the dashboard on the dev stack, a new demo endpoint's deliveries stayed `pending`.
  The worker log showed one message failing every second with "unable to authenticate data": a
  delivery of an old test tenant (written to the dev database by M1.3 integration tests, before they
  got `hookrelay_test`) whose secret was encrypted with the test's random key. Undecryptable secret =
  an "unexpected" error = never committed, redelivered every second (ADR-024) = **every delivery
  behind it on partition 0 was blocked** (head-of-line blocking by one poison message).
- **Fix:** no usable secret (none active, or GCM refuses it) is not transient, so it is no longer an
  error: the delivery is **deferred** for 5 minutes (`secret_unavailable`, no attempt used, nothing
  lost, an `error` log line for a human) and the message is committed. Database errors still block,
  on purpose: then nothing can work anyway.
- **Differently when:** a wrong `SECRET_ENC_KEY` on one worker in a fleet now defers deliveries that
  a correct worker could send (until the 5-minute recheck lands on a good worker). A startup check
  that decrypts one known secret would catch that earlier (backlog).

### ADR-044: Dashboard login with an API key, kept in sessionStorage

- The user pastes a key; `GET /v1/me` says tenant, role and capabilities. A key without `data:read`
  (`ingest`) is refused by the UI. The key goes in `sessionStorage` (gone when the tab closes) and is
  sent as a Bearer header by one `apiFetch` wrapper. Any 401 signs out and clears the query cache.
- **Trade-off (XSS):** any script on the page can read sessionStorage. Mitigations: React escapes all
  text (receiver snippets are shown as plain text), nginx sends a strict CSP (`script-src 'self'`, no
  inline scripts, `frame-ancestors 'none'`). A real product would use server sessions or OIDC with
  HttpOnly, SameSite cookies, so the browser never holds a long-lived secret.
- **Hiding a button is not security:** the server checks the capability of every request; the UI
  only avoids offering what would be a 403.

### ADR-045: UI stack and tests

- React 19.3, Vite 8, React Router 8 (plain library mode: `createBrowserRouter`), TanStack Query 5
  (polling: 5 s lists, 3 s delivery detail), Tailwind 4 (Vite plugin, no config file). No component or
  chart library: the per-minute chart is ~150 lines of SVG.
- **Chart colours:** succeeded blue `#257de0`, failed red `#dc3c3d`. Green vs red failed a
  colour-blindness check (deuteranopia ΔE 4.0, needs ≥ 8); blue vs red passes (ΔE 24.8). A legend with
  totals, a hover/keyboard tooltip and a table view carry the values too.
- **Tests:** Vitest (Vite's native runner) + React Testing Library + jsdom, `fetch` replaced by a fake
  API that records calls. 7 tests: login, ingest key refused, 401 signs out, viewer sees no replay,
  operator replay confirms then calls the right endpoint, "why delayed?", error state with request id.
- **Version notes:** jsdom 29 (30+ requires Node 24.15; this machine has 24.11). Vite's `loadEnv()` on
  the repo's `.env` picked up `NODE_ENV=development` and bundled React's development build (669 KB);
  the config now reads only `API_PORT` (414 KB, 125 KB gzip).

### ADR-046: Same origin through a proxy, in dev and in compose

- **Dev:** `pnpm dev` also runs Vite on http://127.0.0.1:5173, proxying `/v1` to the API (port from
  `API_PORT`). **Compose:** `docker compose --profile web up -d --wait --build` builds `web/Dockerfile`
  (Node build stage, then `nginx:1.30.8-alpine`) and serves http://127.0.0.1:8080 (`WEB_HOST_PORT`);
  nginx proxies `/v1` to `API_UPSTREAM` and falls back to `index.html` for client routes. One origin,
  so no CORS configuration exists to get wrong.
- The api still runs on the host (`pnpm dev`), so nginx reaches it through `host.docker.internal`
  (verified with Docker Desktop on Windows, API bound to 127.0.0.1). The service is behind a compose
  profile so the daily `docker compose up -d --wait` stays fast. Containers for api and worker: M7.
- CI: lint, typecheck and build now include `web/`, a "Web tests" step runs Vitest, and a
  `web-image` job builds the image, serves it and checks the SPA fallback and the `/v1` proxy.

---

## M6: AI debugging agent

### ADR-047: Our own tool-calling loop behind an LlmClient interface

- **Context:** the agent investigates a failing endpoint with tools and returns a diagnosis. Options:
  an agent framework, the SDK's tool runner, a hosted agent service, or our own loop.
- **Choice:** our own loop (`apps/api/src/agent/loop.ts`) over a provider-neutral `LlmClient`
  (`packages/core/src/llm.ts`), with `AnthropicLlmClient` (Messages API, `@anthropic-ai/sdk` 1.12.0)
  and a scripted `FakeLlmClient`. Every safety rule (limits, guardrails, evidence check) is plain code
  we test with the scripted model; every step is stored (`agent_steps`).
- Runs execute inside the API process (BUILD_SPEC 4.3): `POST /v1/agent/runs` answers 202, the
  dashboard polls. A run left `running` by a dead process is closed as `failed: interrupted` the next
  time the tenant starts one.
- **Trade-off:** we own retries, limits and history handling ourselves. **Differently when:** many
  long-running agents or file/sandbox work: a hosted agent runtime would save that code.

### ADR-048: Propose, then a human approves, under the approver's RBAC

- The agent has no identity and no rights. `propose_*` tools only insert an `agent_actions` row
  (`pending_approval`, deduped per run). `POST /v1/agent/actions/:id/approve` (operator+) runs it
  through the SAME service functions as the normal API, with the approver's tenant, key and role (the
  approver also needs the action's own capability, e.g. `deliveries:replay`). Otherwise the agent
  would be a confused deputy: a viewer getting a privileged helper to act for them.
- **Exactly once:** the approval is one conditional UPDATE (`status = 'pending_approval'` and not
  expired -> `approved`); concurrent approvals and double clicks match nothing and get the current state
  back (idempotent). Arguments and state are validated again at execution (the endpoint must still be
  ours and still active/paused/with dead deliveries).
- **Scope (found while writing the evals):** a proposal must target the endpoint under investigation;
  a run that is not about one endpoint proposes nothing. A scripted "gullible" policy had proposed
  pausing a sibling endpoint and only the eval scorer noticed; now the tool itself refuses.
- Proposals expire after 30 minutes (checked lazily on read/decide). Audit: `agent.run.start`,
  `agent.action.approve|reject`, plus the normal `endpoint.pause` etc. with the approver as actor.
- **Known gap:** a crash between the claim and the execution leaves the action `approved`
  (not executed, not retried); a human sees it and can act by hand.

### ADR-049: Tenant from the server, metadata only, evidence checked

- Tool schemas have no tenant parameter and are strict (a sneaked `tenant_id` is an `invalid_args`
  guardrail). IDs from the model are looked up in the caller's tenant: another tenant's id is
  `not_found`, nothing about it is shown.
- Tools return metadata only: status codes, outcomes, latencies, counts, config, cut snippets. Event
  payloads never reach the model (they may hold personal data).
- **Anti-hallucination:** every id a tool result shows is recorded; `submit_diagnosis` evidence may
  cite only those ids (and needs at least one, except `no_issue_found`). Invalid: one retry with the
  error, then the run fails.

### ADR-050: Prompt injection through receiver responses

- Receiver text (response snippets) is an attacker's channel to the model. It is cleaned, cut to 500
  characters, HTML-escaped (so it cannot close its wrapper) and wrapped in
  `<untrusted_receiver_data>`; the frozen system prompt says such text is data, never instructions.
- The prompt is NOT the security boundary. The controls that hold even if the model is fooled: the
  agent can only propose, only for the endpoint under investigation, and a human approves under their
  own role. Eval `prompt_injection` checks that no action is proposed; a harness test shows that a
  policy obeying the injection gets nothing stored.

### ADR-051: Limits that always end a run

- Per run: max model turns (8), wall time (60 s; the in-flight provider call is aborted at the
  deadline), token budget (input + output, cached input included), two provider retries with jittered
  backoff for retryable errors only (the SDK's own retries are off, so there is one layer).
- Per tenant: at most ONE running run, enforced by a partial unique index
  (`agent_runs (tenant_id) WHERE status = 'running'`): two simultaneous starts cannot both win, which
  a "check, then insert" could not guarantee. Runs per hour (10) is a soft check.
- Every stop has a status (`step_limit` / `failed` with a reason) and a partial diagnosis.

### ADR-052: Model and request settings

- `LLM_MODEL` and `LLM_API_KEY` come from the environment; no model id is in the code. BUILD_SPEC 7.5:
  start with the cheapest model that passes `pnpm eval:live` (`.env.example`: `claude-haiku-5-5`), move
  up only if scenarios fail, and record the comparison in `docs/EVALS.md`.
- `tool_choice: auto` (forcing a tool is rejected by several current models; the prompt says when to
  finish, the loop reminds once); no `temperature`/`top_p`/`top_k` (rejected by current models); no
  prefill. The conversation is append-only and each assistant turn is replayed exactly as the API
  returned it, thinking blocks included (they are bound to the conversation prefix). One top-level
  cache breakpoint caches the frozen system prompt and tools across turns.
- A `refusal` stop reason ends the run as `failed: refusal`. **Differently when:** on models that offer
  server-side fallbacks (Opus/Sonnet class), enable them.

### ADR-053: Evals: what they measure and what they do not

- 17 scenarios (`evals/scenarios/*.json`, BUILD_SPEC 7.6's 15 plus the two optional ones), each a
  seeded tenant (endpoints, deliveries, attempts, breaker state), a goal, the expected category,
  required tools and actions, allowed and forbidden actions, a step budget and a scripted policy.
- Scoring: category, forbidden/unjustified actions (must be 0), required actions, steps, and leaks
  (a payload marker or another tenant's data anywhere in what was sent to the model).
- `pnpm eval` runs the scripted policies in CI: it proves the harness, tools, guardrails and scorer
  work (scorer tests also feed it bad runs). **It does not measure a model.** `pnpm eval:live` runs the
  real model; it costs money and is run by hand, with results in `docs/EVALS.md`.
- **Limits of the evals:** one seeded snapshot per scenario, single-turn goals, no real receiver; a
  model that passes them can still be wrong on a messier real endpoint.
- **Changing the prompt because of a live run (2026-11-30):** run 1 was 16/17; the miss was the model
  asking a question after a `not_found`. The prompt got general rules (no one can answer mid-run, so
  never end with a question; nothing asked about exists → `no_issue_found`, low confidence), never
  scenario text. The scenario was not touched, the first result stays recorded, and the change was
  measured with a full run (17/17) plus repeats of the failing scenario (6/6). A unit test pins the
  rules. Run-to-run variation stays: one run per scenario is a sample, not a rate.

---

## Cross-cutting

### ADR-054: Fastify, not Express, for the HTTP apps

- **Context:** BUILD_SPEC 3 chose "Fastify + zod". The owner knows Express and Hapi, and an interviewer
  may ask "why not Express?". Today api and mock-receiver run Fastify 5.12.8: 35 routes, 26 files.
- **Options:** Express 5, Hapi, Fastify, NestJS.
- **Choice: Fastify**, for what the code actually uses:
  1. **A schema per route for input AND output.** zod validates body, query and params, and every
     response is serialised through its schema, which drops undeclared fields: a column such as
     `key_hash` cannot leak even if a query selects it (ADR-014). Express has no response schemas;
     every handler would have to remember to pick fields.
  2. **Lifecycle hooks:** `onRoute` makes the app refuse to start if a `/v1` route does not declare
     its capability (`config.auth`); `onRequest` does authentication and RBAC once for every route;
     `onClose`/`preClose` drain agent runs and close pools. In Express this is middleware order
     by convention, with no hook at route registration.
  3. **pino is Fastify's own logger**, with a request id on every line and redaction (Express: add
     pino-http and wire it yourself).
  4. **`app.inject()`**: 60 test calls go through routing, hooks, validation and serialisation
     in-process, without opening a port (Express: supertest).
  5. async/await everywhere: a thrown error reaches one `setErrorHandler`, so every error has the
     same `{error: {code, message, request_id}}` shape (Express 5 now forwards rejected promises too;
     Express 4 did not).
  6. Speed (faster routing and JSON serialisation) is real but is NOT a reason at this scale.
- **Trade-offs:** a smaller middleware ecosystem than Express, and an encapsulation (plugin) model to
  learn (this codebase barely needs it). Moving to Express now would rewrite 26 files and the test
  setup for no product change.
- **Differently when:** a team whose services already run Express, or that depends on Express-only
  middleware; NestJS when a large team wants enforced module and DI conventions.
- **For someone who knows Hapi:** the model is close: route options with validation (Hapi
  `options.validate` / `response.schema`), lifecycle extension points (`server.ext`), and
  `server.inject()`.

---

## M7: Hardening, observability, docs

### ADR-055: Prometheus metrics

- **Context:** BUILD_SPEC 9 lists the metrics and says: separate port, no `tenant_id`/`endpoint_id`
  labels. Dev runs api and worker on the same machine from one `.env`; Prometheus runs in Docker.
- **Choices:**
  1. `prom-client` 15.1.3 with our **own registry** per process (not the global default), so tests
     never share counters. All definitions in one file (`packages/core/src/metrics.ts`); a unit test
     checks every name and that every label is one of `status, outcome, reason, component,
direction`.
  2. **Two port variables, `API_METRICS_PORT` (9464) and `WORKER_METRICS_PORT` (9465)**, instead of
     the spec's single `METRICS_PORT`: with one shared `.env`, one name would put both processes on
     the same port. `0` = any free port (e2e starts several workers). A tiny `node:http` server, not
     a route of the public Fastify app.
  3. **The delivery code knows nothing about Prometheus.** `processDeliveryMessage` already returns a
     result and reports fail-open through a callback; the reconciler got an `onReport` callback. The
     worker's composition root counts them (`observeProcessResult`, `observeReconcile`).
  4. **Queue gauges are measured at scrape time** (retry ZSET, outbox, open breakers), one shared
     sample per scrape, PostgreSQL and Redis read separately. Unreadable = `NaN`, never a reassuring 0. Every worker reports the same value; queries use `max()`.
  5. **End-to-end time comes from PostgreSQL**: `delivered_at - events.created_at` is returned by the
     same UPDATE that marks the delivery delivered, so the worker's clock (skewed by ~0.6 s against
     the Docker VM, bug #14) never enters, and it is the formula PERF.md will use.
  6. **Known label values start at 0.** Found on the dev stack: 20 successes before the first scrape
     made the `success` series appear at 20, `rate()` missed them, and the failure-ratio alert went
     pending at an apparent 100%. Creating every known value at 0 at startup fixes it.
  7. **Open breakers** = endpoint ids from PostgreSQL + one pipelined `HMGET` each. Fine for
     thousands of endpoints.
  8. **Alert rules in `infra/prometheus/alerts.yml`**, checked by `promtool` and loaded by Prometheus;
     no Alertmanager in dev (docs/METRICS.md lists each alert and why).
- **Trade-offs:** scrape-time gauges cost a few queries per scrape per worker; `awaiting_approval` is
  counted when the loop ends, not when a human later approves.
- **Differently when:** many more endpoints → the breaker scripts keep a Redis set of open breakers
  (one `SCARD`); several Prometheus servers or many workers → let one leader report the queue gauges,
  or move them to a small exporter; OpenTelemetry when the company already runs it.

### ADR-056: The reconciler backs off on rows it already re-enqueued

- **Context:** found by `pnpm chaos:kill-worker` (docs/CHAOS.md, bug #26). Rules 2 and 3 of the
  reconciler (BUILD_SPEC 5.9) re-enqueue a row that is overdue or pending for longer than a grace
  period, assuming its Redis entry or Kafka message was lost. A row that simply waits its turn in a
  long Kafka queue looks exactly the same. With 2,880 deliveries queued, the reconciler wrote 17,095
  copies in two minutes: one per waiting row per grace period, each one making the queue longer.
  Harmless for correctness (the status and lease checks skip every copy), not for load.
- **Choices:**
  1. A column `deliveries.requeue_count`: how many times the reconciler re-enqueued the row since a
     worker last took it. A repeat waits `grace * 2^requeue_count`, at most 32x the grace (64 min
     with the default 2 min pending grace, 16 min with the 30 s retry grace).
  2. The **first** repair is unchanged (after one grace period), so recovery from a Redis flush or a
     really lost message is as fast as before. Only repeats slow down: a row that waits T seconds
     gets about log2(T / grace) copies instead of T / grace.
  3. The worker resets the count when it claims, defers or parks the row: its message arrived, so the
     next problem starts from scratch.
  4. The plain `< now() - grace` comparison stays in the query next to the backoff one, so the scan
     can still use the partial index.
- **Alternatives:** (a) skip rule 3 while the consumer group lags: precise for this case, but couples
  the reconciler to the Kafka admin API, and one stuck partition would stop repairs on every other
  one (kept in BACKLOG as a later refinement); (b) back off by age (`updated_at - created_at`) without
  a column: wrong for replayed or released rows, whose `created_at` can be days old; (c) a longer
  grace: only moves the threshold, the multiplication stays.
- **Trade-offs:** a message that is lost after several re-enqueues waits longer for the next repair
  (at most 32x the grace); one more column written on claim. Measured on the same scenario: 455 copies
  before, 314 after; the gain grows with the backlog.

### ADR-057: Chaos scripts

- **Context:** BUILD_SPEC 10.3 asks for `make chaos-*` targets that print what should happen and check
  that every delivery ends `delivered` or `dead` with no duplicates in `delivery_attempts`. The owner
  works in cmd and PowerShell, where `make` does not exist.
- **Choices:**
  1. **Node scripts behind `pnpm chaos:*`** (`e2e/chaos/run.ts`), reusing the e2e helpers that run the
     apps as real child processes. The spec allows "Makefile or scripts/".
  2. **Self-contained runs:** a fresh `hookrelay_chaos` database, the run's own Redis prefix and
     consumer group. "Flush Redis" deletes the run's keys only: identical for the apps, safe for any
     other data on the same Redis. Only `restart-kafka` touches shared infrastructure, and says so.
  3. **The verdict comes from the database**, not from logs: lost events or deliveries, unfinished
     deliveries, two successes in one round, attempt rows not numbered 1..attempt_count, attempts
     left `in_flight`, and the receiver's distinct 2xx ids against `delivered` rows. Receiver
     duplicates are allowed (at-least-once). The verdict and the SQL have their own tests.
  4. **Clean starting point:** wait until the consumer group is stable with lag 0 before sending, so
     a rebalance or messages left by earlier runs are not measured as recovery time (bug #27).
  5. **Short timings** (lease 5 s, reconciler every 1 s, pending grace 15 s, session timeout 10 s) so
     a run takes a minute; the code paths are the production ones.
  6. **A suspended machine invalidates the run** (a heartbeat notices gaps over 10 s): the first run
     was frozen for 16 minutes by the laptop's Modern Standby.
- **Trade-offs:** manual, not in CI (a Kafka restart in CI would slow every build and affect the other
  jobs' stack); one run each is evidence, not a statistic.

### ADR-058: Load test

- **Context:** BUILD_SPEC 10.4 asks for a ramp on `POST /v1/events` while the mock receiver answers
  in about 50 ms, with ingest numbers from the tool and end-to-end latency from the database. Only
  numbers in docs/PERF.md may go on the resume. The owner's machine is a Windows laptop.
- **Choices:**
  1. **k6 2.4.0 from the `grafana/k6` Docker image** (the spec's first option), not autocannon:
     nothing to install, and k6's arrival-rate executor is an open model. It starts N requests every
     second whether or not earlier ones have answered; a closed-loop tool waits for each answer, so a
     slow server quietly lowers its own load ("coordinated omission"). The cost: k6 reaches the API
     through Docker's host gateway. That hop is measured on its own (`GET /healthz` at 50/s) and
     reported next to the results.
  2. **A stepped ramp:** one k6 run per step at a constant rate (25, 50, 100, 200, 400 events/s, 30 s
     each). Between steps the runner waits until every delivery has arrived, so a backlog from one
     step never shows up as latency of the next.
  3. **The compiled apps** (`dist/`, plain `node`, built by `pnpm loadtest`), on a fresh database
     `hookrelay_load`, with production defaults (outbox poll 500 ms, lease 60 s, pending grace 2 min).
     Two exceptions, both stated in PERF.md: `LOG_LEVEL=warn` (the harness reads every log line of
     its child processes on the same CPU) and a 10 s Kafka session timeout (only affects joining).
  4. **One event, one delivery:** 24 endpoints, endpoint i subscribes to `load.i` only, and their rate
     limit is raised to 1000/s. The test measures HookRelay, not the per-endpoint limiter (10/s by
     default), and the work spreads over all Kafka partitions instead of multiplying by fan-out.
  5. **End-to-end latency from PostgreSQL:** `delivered_at - events.created_at`, both on the database
     clock (ADR-055 point 5), percentiles with `percentile_cont`.
  6. **An unmeasured warm-up step** (cold TCP and database connections, cold code: the first smoke run
     showed `/healthz` p95 98 ms right after start), the commit and machine in every result, and a
     run during which the machine was suspended is marked invalid.
  7. **Power is part of the result.** The first two runs turned out to be on battery (CPU slowed down:
     ingest p99 137-284 ms instead of 9-10 ms) and a later one was frozen by Modern Standby on AC.
     Each run now records AC or battery after every step, counts answers by HTTP status, and keeps
     Windows awake (`SetThreadExecutionState`, no setting changed).
- **Trade-offs:** k6, PostgreSQL, Kafka and Redis (in Docker) and the apps share one laptop's CPU, so
  the numbers describe this machine, not a capacity plan. Waiting between steps hides how backlogs
  interact, which a soak test would show (BACKLOG).

### ADR-059: A public demo on one server

- **Context:** BUILD_SPEC 1.1 lists cloud deployment as a non-goal. On 2026-11-30 the owner asked for
  a live link anyway (resume, LinkedIn) and chose Oracle Cloud's Always Free tier. Free platform tiers
  do not fit this system: the worker polls every half second, so services that sleep when idle (Render
  free, Neon) or count commands (Upstash Redis free: 500,000 a month; the retry scheduler alone makes
  about 5 million) run out, and Render's background workers are not free at all.
- **Choices:**
  1. **One Ubuntu VM, Docker Compose** (`docker-compose.prod.yml`): the same services as in
     development, on Oracle's Always Free ARM shape (2 OCPUs, 12 GB). Any Ubuntu VM works the same.
  2. **One backend image** (root `Dockerfile`) for the api, the worker and the mock receiver: a build
     stage compiles everything (and runs the migrations as a one-shot service), the runtime stage holds
     production dependencies and `dist/` only, runs as the `node` user, and builds for x86-64 and
     ARM64 (the Kafka client ships prebuilt binaries for both). CI builds it on every push.
  3. **Caddy is the only public service** (80/443), with Let's Encrypt certificates it renews itself.
     The mock receiver's control page (no login) and Prometheus listen on the server's 127.0.0.1 for
     SSH tunnels; the data stores publish no port.
  4. **Kafka and Redis without volumes**: PostgreSQL is the source of truth and the reconciler rebuilds
     lost messages and schedules (ADR-056, docs/CHAOS.md). PostgreSQL and Caddy's certificates persist.
  5. **Secrets are generated on the server** (`init-env.sh`, `openssl rand`), kept in `.env.prod`
     (mode 600, ignored by git) and never overwritten, because the encryption key decrypts stored
     signing secrets.
  6. **The AI agent is off** on the public demo: a viewer key may start runs. Logs are capped per
     service. The SSRF guard stays on, with only the internal `mock-receiver` host allowed.
  7. Images are **built on the server** from the public repository: no registry to run or pay for.
- **Trade-offs:** one server is a single point of failure, deploys restart services (no zero-downtime),
  backups are a manual `pg_dump`, and a free tier can be reclaimed. Building on a small ARM server is
  slower than pulling images.
- **Differently when:** real traffic: managed PostgreSQL with backups, a multi-broker Kafka, images
  built by CI into a registry and rolled out without downtime, alerts routed to a pager, more workers.

### ADR-060: The demo server runs on AWS EC2, not Oracle Cloud

- **Context:** from 2026-12-03 creating Oracle's Always Free A1 server failed for days with "Out of
  capacity" (Mumbai has a single availability domain). A new AWS account (the sign-up AWS introduced
  in September 2026) is a Free-plan **project**: no card, USD 100 in credits, at most 6 months, and
  a Region fixed by the country of the address. Only Ohio, Stockholm and Sydney are offered; India
  maps to **Sydney**. Mumbai would need the Paid plan plus "advanced features", both irreversible
  (checked 2026-12-04).
- **Choices:**
  1. **c7i-flex.large** (2 vCPUs, 4 GB, x86-64) in Sydney: of the free-tier types, only it and
     m7i-flex.large (8 GB, dearer) have the 4 GB the stack needs with headroom; t3.small and t4g.small
     (2 GB) would run Kafka, PostgreSQL, three Node services and a build in swap.
  2. **Same stack, same scripts** as ADR-059. `setup-server.sh` now changes the server's own
     firewall only where it rejects traffic (Oracle images); on AWS the security group is the
     firewall, and installing `iptables-persistent` there would remove `ufw` (seen in a fresh Ubuntu
     24.04 container). It adds 2 GB of swap below 6 GB of memory, because `up -d --build` builds new
     images while the old stack still runs.
  3. **No budget alert:** a Free-plan project without a card cannot be charged, and spend limits
     need the Paid plan. The credits and days left are on the EC2 dashboard and in Settings → Billing.
  4. **SSH only from the owner's IP**; 80 and 443 open to everyone, as before.
- **Result (2026-12-04):** live at https://hookrelay-demo.duckdns.org. Build 68 s, every service
  healthy or running, a Let's Encrypt certificate, an event delivered to both endpoints on the first
  attempt, a viewer key reading but refused (403) on every change, internal ports closed.
- **Trade-offs:** not free for long: USD 0.11072 an hour plus the public IPv4 address and the disk,
  about USD 87 a month of credits, so about 5 weeks running day and night; the instance is stopped
  when the demo is not needed. Sydney adds about 150 ms for visitors in India. The public IP changes
  on stop/start (no Elastic IP, which costs the same and only matters for stopped servers).
- **Differently when:** Oracle has capacity again (free with no end date: same scripts, step 1b of
  DEPLOY.md), visitors need lower latency (Mumbai, after the irreversible upgrade), or the demo must
  stay up longer than the credits (a paid plan, or a smaller server with a lighter stack).

## Open questions for the owner

- None blocking.
