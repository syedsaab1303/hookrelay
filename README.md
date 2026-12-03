# HookRelay

[![CI](https://github.com/syedsaab1303/hookrelay/actions/workflows/ci.yml/badge.svg)](https://github.com/syedsaab1303/hookrelay/actions/workflows/ci.yml)

A multi-tenant webhook delivery platform. Producers send events to one API; HookRelay delivers
them to each customer's endpoint with HMAC signatures, retries with backoff, a dead-letter queue
and replay, per-endpoint rate limits and circuit breakers. PostgreSQL is the source of truth,
Kafka carries the work, Redis schedules and throttles. An AI agent helps debug failing endpoints,
but can only _propose_ changes that a human approves.

> **Status:** **M0-M6** are done: auth, RBAC and tenant isolation; ingest with a transactional outbox;
> a Kafka worker with lease claims and Standard Webhooks signing; retries with jittered backoff on a
> Redis sorted set, a dead-letter queue, replay and a self-healing reconciler; per-endpoint rate
> limits, circuit breakers and an SSRF guard; a thin React dashboard; an AI debugging agent that
> investigates with read-only tools and only proposes changes a human approves. M7: Prometheus
> metrics with alert rules, chaos scripts (a killed worker, a Redis flush, a Kafka restart: all
> pass), a k6 load test and a [live demo](#live-demo) on AWS. Left: docs polish. See
> [the roadmap](#roadmap). Nothing below is claimed until its test passes.

## Live demo

**https://hookrelay-demo.duckdns.org**: the whole stack on one AWS EC2 server, with Docker Compose
behind Caddy (HTTPS). Sign in with the read-only **viewer** key:

```
hr_live__WkBAbEpOS7bxHPyBnjfQxXBEgVYO55D8B-8vWMlSFE
```

A viewer sees the endpoints, events, deliveries with their attempt timeline and the dead letters.
Every change (replay, pause, API keys) answers 403, and the AI agent is off on this server. It runs
on free-tier credits, so it may be stopped at times; everything also runs locally
([Quickstart](#quickstart)). How it is deployed: [docs/DEPLOY.md](docs/DEPLOY.md).

## Architecture

```mermaid
flowchart LR
  P[Producer app] -->|POST /v1/events + API key| API[API service]
  API -->|"1 txn: event + deliveries + outbox"| PG[(PostgreSQL)]
  PG -->|poll FOR UPDATE SKIP LOCKED| OB[Outbox relay]
  OB -->|publish key=endpoint_id| K[(Kafka deliveries.v1)]
  K --> W["Worker: consumer group"]
  W -->|claim lease, record attempt| PG
  W -->|breaker + token bucket| R[(Redis)]
  W -->|signed POST, SSRF-guarded| E[Customer endpoint]
  W -->|"failure: ZADD due time"| R
  R -->|"due items: Lua pop"| S[Retry scheduler]
  S -->|re-publish| K
  W -->|"exhausted: status dead"| DLQ[(deliveries.dlq.v1)]
  REC[Reconciler] -->|find stuck rows| PG
  REC -->|re-enqueue via outbox| OB
  UI[React dashboard] -->|API key| API
  AG[Agent runner] -->|read tools + proposals| API
```

Kafka messages are only pointers (`delivery_id`, `round`, reason). If Kafka or Redis loses data,
the reconciler rebuilds the work from PostgreSQL.

## Quickstart

Requirements: Node.js 24, pnpm 12 (`npm i -g pnpm@12.20.0`), Docker with Compose v2.

```bash
pnpm install
pnpm init:env                     # creates .env (never committed) and generates SECRET_ENC_KEY
docker compose up -d --wait       # Postgres, Redis, Kafka (topics created), Prometheus
pnpm migrate                      # apply SQL migrations
pnpm seed                         # demo tenant: one API key per role + 2 endpoints (printed once)
pnpm dev                          # api :3000, worker, mock receiver :4000, dashboard :5173
```

Open the dashboard at http://127.0.0.1:5173 and paste a key from `pnpm seed` (admin, operator or
viewer: each role sees only the buttons it may use; the API enforces the same rules on every call).
The same dashboard as a container (nginx serving the production build, proxying `/v1` to the API on
your machine): `docker compose --profile web up -d --wait --build`, then http://127.0.0.1:8080
(`WEB_HOST_PORT` in `.env` if 8080 is taken).

`pnpm seed` also gives the mock receiver each demo endpoint's signing secret (when it is running), so
it can verify signatures. Its control page, http://127.0.0.1:4000, shows every webhook it received,
whether the signature verified and whether it was a duplicate, and lets you switch a hook to a failure
mode (500s, timeouts, 429, redirects, ...).

Check it (on Windows PowerShell type `curl.exe`, not `curl`):

```bash
curl http://127.0.0.1:3000/healthz   # {"status":"ok"}
curl http://127.0.0.1:3000/readyz    # {"status":"ok","checks":{"postgres":"ok","redis":"ok","kafka":"ok"}}
curl -H "Authorization: Bearer hr_live_..." http://127.0.0.1:3000/v1/me          # paste a key from pnpm seed
curl -H "Authorization: Bearer hr_live_..." http://127.0.0.1:3000/v1/endpoints
# send an event (ingest/operator/admin key); watch it arrive on the receiver's control page
curl -X POST -H "Authorization: Bearer hr_live_..." -H "content-type: application/json"      -d '{"type":"order.created","payload":{"order_id":"ord_1"}}' http://127.0.0.1:3000/v1/events
```

**Metrics.** The api and the worker serve Prometheus metrics on their own ports
(http://127.0.0.1:9464/metrics and http://127.0.0.1:9465/metrics). The compose Prometheus scrapes
them: http://127.0.0.1:9090, Status → Targets shows `api` and `worker`, Alerts shows the rules.
What each metric means and what it alerts on: [docs/METRICS.md](docs/METRICS.md).

**AI debugging agent (optional).** Put `LLM_API_KEY` and `LLM_MODEL` in `.env` (see `.env.example`;
using it costs money, so set a spend limit in the provider console). Then open an endpoint in the
dashboard and click **Diagnose with AI**, or use the **AI agent** page. The agent reads metadata only
(never payloads), may only propose pause / resume / replay / test for the endpoint you asked about, and
an operator approves each proposal; it then runs with the approver's role. Without a key the agent
endpoints answer 503 and the dashboard says so.

**Port already in use?** Another local project may hold 5432, 6379, 9094 or 9090. Change the
`*_HOST_PORT` variables in `.env` and the matching URL (for example `REDIS_HOST_PORT=6381` and
`REDIS_URL=redis://127.0.0.1:6381`), then run `docker compose up -d --wait` again.

URLs use `127.0.0.1`, not `localhost`: on some machines `localhost` resolves to IPv6 `::1` first,
where another program can be listening (for example WSL's port relay), and connections fail with
`ECONNRESET`.

## Scripts

| Command                      | What it does                                             |
| ---------------------------- | -------------------------------------------------------- |
| `pnpm dev`                   | api, worker, mock-receiver and dashboard in watch mode   |
| `pnpm lint`                  | ESLint (type-aware) and Prettier check                   |
| `pnpm typecheck`             | `tsc --noEmit` in every package                          |
| `pnpm test`                  | unit tests (Jest, no Docker needed)                      |
| `pnpm test:integration`      | integration tests on their own `hookrelay_test` database |
| `pnpm test:e2e`              | real api, worker and receiver processes, fresh database  |
| `pnpm chaos:kill-worker`     | chaos run: SIGKILL a worker mid-delivery, then check     |
| `pnpm chaos:flush-redis`     | chaos run: delete Redis keys while retries wait          |
| `pnpm chaos:restart-kafka`   | chaos run: restart the Kafka container under load        |
| `pnpm loadtest`              | k6 load test on the compiled apps (Docker), see PERF.md  |
| `pnpm --filter web test`     | dashboard tests (Vitest + React Testing Library)         |
| `pnpm eval`                  | agent evals with scripted policies (harness, guardrails) |
| `pnpm eval:live`             | agent evals with the real model (costs money, manual)    |
| `pnpm build`                 | compile every package to `dist/`                         |
| `pnpm migrate` / `:down`     | apply all pending migrations / roll back the latest one  |
| `pnpm migrate:create <name>` | new SQL migration file in `infra/migrations`             |
| `pnpm init:env`              | create `.env`, or add variables missing from it          |
| `pnpm seed`                  | new demo tenant with keys and endpoints                  |

`pnpm loadtest` builds the apps and runs the k6 load test (Docker): results and how to read them in
[docs/PERF.md](docs/PERF.md).

## Deployment

The [live demo](#live-demo) runs the whole stack on one AWS EC2 server with Docker Compose, behind
Caddy (HTTPS): one backend image for the api, worker and mock receiver (`Dockerfile`, x86-64 and
ARM64), `docker-compose.prod.yml`, and three scripts in `scripts/deploy/`. Only ports 80 and 443 are
public. Step by step, on AWS EC2 (Free plan credits) or Oracle Cloud: [docs/DEPLOY.md](docs/DEPLOY.md).

## Repository layout

```
apps/
  api/            Fastify HTTP API (auth, ingest, admin, agent endpoints)
  worker/         Kafka consumer, retry scheduler, outbox relay, reconciler
  mock-receiver/  fake customer endpoint: verifies signatures, dedupes, failure modes
packages/
  core/           shared: config, logger, db, Redis/Kafka clients, signing, schemas
web/              React dashboard (Vite); nginx image in web/Dockerfile
e2e/              end-to-end tests and chaos scripts that run the apps as real processes
evals/            agent eval scenarios, harness and scorer
loadtest/         k6 load test (stepped ramp) and its report
infra/
  migrations/     plain SQL migrations
  kafka/          topic init script
  prometheus/     scrape configs and alert rules
  caddy/          HTTPS reverse proxy of the production stack
scripts/deploy/   server setup, secrets and compose wrapper for docker-compose.prod.yml
Dockerfile        backend image (api, worker, mock receiver)
docs/             decisions, learning log, interview notes, backlog
```

Tests live next to each package in `test/`: `*.test.ts` are unit tests, `*.int.test.ts` need the
compose stack, and `e2e/test/*.e2e.test.ts` start the apps as processes against it. `web/` uses
Vitest instead of Jest because it is Vite's native runner (same config, same transforms).

## Roadmap

| Milestone | Scope                                                               | Status              |
| --------- | ------------------------------------------------------------------- | ------------------- |
| M0        | Monorepo, tooling, compose stack, schema, health checks, CI         | done                |
| M1        | API keys + RBAC, tenant scoping, endpoints CRUD, ingest, outbox     | done                |
| M2        | Kafka worker, lease claim, Standard Webhooks signing, mock receiver | done                |
| M3        | Backoff with jitter on a Redis ZSET, DLQ, replay, reconciler        | done                |
| M4        | Rate limiter, circuit breaker, SSRF guard, secret rotation          | done                |
| M5        | React dashboard                                                     | done                |
| M6        | AI debugging agent with approvals, limits, audit trail and evals    | done                |
| M7        | Metrics, chaos scripts, load test, live demo, docs                  | all but docs polish |

- Live model eval on `claude-haiku-5-5` (2026-11-30): 16/17 at first (the agent asked a question
  instead of finishing when an id did not exist), 17/17 after a prompt fix, 0 forbidden actions and 0
  leaks in both runs. Details, including what is not proven: [docs/EVALS.md](docs/EVALS.md).
- Chaos runs (2026-11-30): a worker killed mid-delivery, Redis flushed while 120 retries waited, Kafka
  restarted under load. All pass: nothing lost, nothing sent twice by our own record, ingest kept
  answering 202 while Kafka was down. The runs also found a reconciler bug (fixed): [docs/CHAOS.md](docs/CHAOS.md).
- Load test (2026-11-30, k6, one laptop): ingest up to about 200 events/s with p99 under 15 ms;
  end-to-end at 25 events/s with 50 ms receivers p50 about 0.4 s, p99 about 1 s; delivery is the
  bottleneck at 30-63 per second with two workers. Method, all runs and limits: [docs/PERF.md](docs/PERF.md).

## Documentation

- [docs/DECISIONS.md](docs/DECISIONS.md): architecture decisions and trade-offs
- [docs/RECEIVER_GUIDE.md](docs/RECEIVER_GUIDE.md): how to verify and dedupe HookRelay webhooks
- [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md): SSRF, tenant isolation, secrets, hostile receivers, the agent
- [docs/EVALS.md](docs/EVALS.md): the agent's eval scenarios and results
- [docs/METRICS.md](docs/METRICS.md): Prometheus metrics, what each means, and the alert on it
- [docs/CHAOS.md](docs/CHAOS.md): chaos scripts, what they check, results and findings
- [docs/PERF.md](docs/PERF.md): load test method, results per run, and what they do not prove
- [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md): a 5-minute live demo, what to show and what to say
- [docs/CLAIMS.md](docs/CLAIMS.md): every resume claim and the test or run that proves it
- [docs/DEPLOY.md](docs/DEPLOY.md): a public demo on one server (Docker Compose, Caddy, HTTPS)
- [docs/LEARNING_LOG.md](docs/LEARNING_LOG.md): what was built in each milestone and why
- [docs/BACKLOG.md](docs/BACKLOG.md): ideas deliberately left out
- [BUILD_SPEC.md](BUILD_SPEC.md): the full specification

## License

[MIT](LICENSE)
