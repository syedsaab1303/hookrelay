# Resume claims: the proof

BUILD_SPEC section 2 lists the three resume bullets and, for every clause, when it counts as true and
what proves it. Section 16 says: run every proof before the resume is updated, and remove any clause
that fails. This page is that check.

**Checked on 2026-11-30 at commit `1391126`**, on the owner's laptop (on AC power) and in GitHub
Actions. Every clause passed.

## The bullets

1. Built a Kafka-based webhook delivery service: HMAC-signed payloads, at-least-once delivery with
   idempotent consumers, exponential backoff with jitter (Redis sorted sets), dead-letter queue and
   replay API.
2. Added per-endpoint rate limiting and a circuit breaker in Redis, tenant-scoped RBAC API keys, a
   transactional outbox and Prometheus metrics; covered by Jest tests and a GitHub Actions pipeline.
3. Built an AI debugging agent (LLM tool calling) that diagnoses failing endpoints; write actions
   (pause, replay) need human approval under the caller's RBAC, with step limits, audit trail and an
   eval suite.

Numbers (events per second, latency) are not part of the bullets. If one is added, it must come from
the "Numbers that may be quoted" section of [PERF.md](PERF.md), with "on a laptop".

## Proof per clause

Test names are quoted as they appear in the files.

| #   | Clause                                                    | What proves it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Result                           |
| --- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| 1a  | Kafka-based                                               | `apps/worker/test/outbox-relay.int.test.ts` and `delivery-consumer.int.test.ts` (outbox → `deliveries.v1` → consumer, commit after handling); `e2e/test/delivery.e2e.test.ts` "happy path: delivered once, signature verified by the receiver" (real api, Kafka, worker); `e2e/test/retries.e2e.test.ts` scenario 2 (retries go scheduler → outbox → Kafka); the dev-stack demo run of [DEMO_SCRIPT.md](DEMO_SCRIPT.md)                                                                                        | ✅                               |
| 1b  | HMAC-signed payloads                                      | `packages/core/test/signing.test.ts` "matches the Standard Webhooks reference vector", rotation; `apps/mock-receiver/test/verification.test.ts` "rejects a TAMPERED body with 400 invalid signature", "rejects a replayed request older than 5 minutes"; e2e "a receiver holding a different secret rejects the signature"                                                                                                                                                                                     | ✅                               |
| 1c  | At-least-once, idempotent consumers                       | `e2e/test/worker-crash.e2e.test.ts` (SIGKILL mid-delivery: lease expires, delivered again, receiver sees the same `webhook-id` twice); `pnpm chaos:kill-worker` today: PASS, 300/300 delivered, 2 orphaned attempts closed as `lease_expired`, no double success ([CHAOS.md](CHAOS.md)); duplicates: `process-message.int.test.ts` "DUPLICATE message: the second copy is skipped, so there is one attempt and one HTTP call", e2e "a duplicate Kafka message creates no second attempt and no second request" | ✅                               |
| 1d  | Backoff with jitter on Redis sorted sets                  | `packages/core/test/backoff.test.ts` "is deterministic with a seeded RNG", "spreads a herd"; `packages/core/test/redis-scripts.int.test.ts` "retry schedule (sorted set + atomic Lua pop)", "two schedulers popping at the same time never get the same member"; `process-message.int.test.ts` "a failed attempt is recorded and the retry is scheduled after the backoff (DB + Redis ZSET)"                                                                                                                   | ✅                               |
| 1e  | Dead-letter queue                                         | `process-message.int.test.ts` "the last attempt of the round makes the delivery dead and writes the DLQ outbox row in the same transaction"; e2e scenario 3 "down past max attempts -> dead (DLQ topic) -> replay -> delivered in round 2"; `delivery-actions.int.test.ts` "?status=dead is the dead-letter list"; the dashboard's Dead letters screen (demo run: dead after 47 s with the demo profile)                                                                                                       | ✅                               |
| 1f  | Replay API                                                | `delivery-actions.int.test.ts` "replay of a dead delivery starts round 2 (budget reset, history kept) and goes through the outbox", "bulk replay of an endpoint respects max and is audited"; e2e scenario 3                                                                                                                                                                                                                                                                                                   | ✅                               |
| 2a  | Per-endpoint rate limiting (Redis)                        | `redis-scripts.int.test.ts` "two workers share one bucket: together they never exceed burst + rate"; `process-message.int.test.ts` "rate limit: with no token left the delivery is deferred and no attempt is used"; e2e scenario 6 (100 events, limit 10/s, two workers: all delivered within the limit)                                                                                                                                                                                                      | ✅                               |
| 2b  | Circuit breaker (Redis)                                   | `redis-scripts.int.test.ts` "closed -> open after N consecutive failures", "after the cooldown, EXACTLY ONE probe is let through (10 workers asking at once)", "probe success -> closed", "probe failure -> open again with a doubled cooldown"; e2e scenario 7 "the breaker opens while the receiver is down (hits stop), then recovers via one probe"                                                                                                                                                        | ✅                               |
| 2c  | Tenant-scoped RBAC API keys                               | `packages/core/test/rbac.test.ts` "RBAC matrix (every cell)"; `tenant-scope.test.ts`; `endpoints.int.test.ts` "another tenant's endpoint is 404 for get and patch, and stays unchanged" (and the same in events, deliveries, agent and dashboard tests); demo run: a viewer's replay is 403                                                                                                                                                                                                                    | ✅                               |
| 2d  | Transactional outbox                                      | `apps/api/test/events.int.test.ts` "is atomic: if the outbox insert fails, the event and its deliveries are not saved"; `outbox-relay.int.test.ts` "crash between publish and mark: messages are duplicated, never lost"; chaos `restart-kafka`: ingest kept answering 202 while Kafka was down                                                                                                                                                                                                                | ✅                               |
| 2e  | Prometheus metrics                                        | `packages/core/test/metrics.test.ts` (every name and label of BUILD_SPEC 9); `apps/api/test/metrics.int.test.ts`, `apps/worker/test/metrics.int.test.ts`; demo run: Prometheus targets `api` and `worker` up, `hookrelay_delivery_attempts_total` graphed ([METRICS.md](METRICS.md))                                                                                                                                                                                                                           | ✅                               |
| 2f  | Jest tests, GitHub Actions                                | today: 442 unit, 203 integration, 15 end-to-end (Jest), 10 dashboard (Vitest), lint, typecheck and build green; GitHub Actions runs lint, typecheck, unit, web tests, build, integration, end-to-end, scripted evals and a web image build on every push: green on `1391126` (badge in the README)                                                                                                                                                                                                             | ✅                               |
| 3a  | LLM tool-calling agent                                    | `AnthropicLlmClient` behind `LlmClient`; live eval on `claude-haiku-5-5`: 17/17 after a prompt fix, 0 forbidden actions, 0 leaks ([EVALS.md](EVALS.md))                                                                                                                                                                                                                                                                                                                                                        | ✅                               |
| 3b  | Write actions need human approval under the caller's RBAC | `apps/api/test/agent.int.test.ts` "approval executes under the APPROVER's key and role; approving again does not execute again", "a viewer cannot approve; ingest keys cannot even start a run", "another tenant sees neither the run nor the action (404)"                                                                                                                                                                                                                                                    | ✅ (UI demo: to do by the owner) |
| 3c  | Step limits                                               | `apps/api/test/agent-loop.test.ts` "step limit: a model that never finishes stops after maxSteps turns", "wall time: a model call that hangs is aborted at the deadline", "token budget": all end with status `step_limit`                                                                                                                                                                                                                                                                                     | ✅                               |
| 3d  | Audit trail                                               | `agent.int.test.ts` "a viewer can start a read-only investigation; the whole trail is stored" (run, steps, tool calls, proposals) and the `audit_log` rows of approvals; the dashboard's AI agent run page                                                                                                                                                                                                                                                                                                     | ✅                               |
| 3e  | Eval suite                                                | 17 scenarios (12 required): `pnpm eval` today 17/17 (scripted, also in CI); `pnpm eval:live` 17/17 on 2026-11-30 ([EVALS.md](EVALS.md))                                                                                                                                                                                                                                                                                                                                                                        | ✅                               |

## The other checks of section 16

| Check                                                                                                     | Result                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Quickstart on a clean clone                                                                               | ✅ Cloned from GitHub at `1391126`: `pnpm install` (12 s), `pnpm init:env`, `pnpm migrate`, the apps with `pnpm dev`'s scripts, `pnpm seed`, an event: both deliveries arrived, signatures verified. On this machine the clone needed its own database, Redis prefix, consumer group and ports, because the dev stack was running (the README's "Port already in use?" covers ports).    |
| README: architecture diagram, CI badge                                                                    | ✅                                                                                                                                                                                                                                                                                                                                                                                       |
| README: screenshots or GIF, demo video                                                                    | ⏳ the owner                                                                                                                                                                                                                                                                                                                                                                             |
| DECISIONS, RECEIVER_GUIDE, THREAT_MODEL, EVALS (live run), PERF (real numbers)                            | ✅ present; two stale lines fixed today                                                                                                                                                                                                                                                                                                                                                  |
| No secrets in git history                                                                                 | ✅ All 55 commits scanned for Anthropic, OpenAI, AWS, GitHub, Slack and Google keys, private keys, HookRelay API keys and `LLM_API_KEY` or `SECRET_ENC_KEY` values: none. Only `.env.example` was ever committed. The four `whsec_` strings are test vectors (the Standard Webhooks reference secret and synthetic bytes); `POSTGRES_PASSWORD: hookrelay` is the local compose password. |
| No employer code, names or data                                                                           | ✅ every domain in the repo is an example or test one (`example.com`, `*.customer.example`, `169.254.169.254` in SSRF tests), every email is a test string; and the owner searched the whole history and the files for his employer's name on 2026-11-30: no match.                                                                                                                      |
| Repo public, description and topics                                                                       | ✅ public; the description and 18 topics below are set (2026-11-30)                                                                                                                                                                                                                                                                                                                      |
| Dependency audit                                                                                          | ✅ `pnpm audit --prod`: no known vulnerabilities. Two moderate advisories in dev-only tools (`glob`, `minimatch`, through Jest and typescript-eslint) are fixed with pnpm overrides in `pnpm-workspace.yaml`; `pnpm audit`: none left (2026-11-30).                                                                                                                                      |
| `INTERVIEW_NOTES.md` answered in the owner's words; can explain `packages/core` and the six [HAND] pieces | ⏳ the owner                                                                                                                                                                                                                                                                                                                                                                             |
| Resume updated; no React on it; numbers only from PERF.md                                                 | ⏳ the owner                                                                                                                                                                                                                                                                                                                                                                             |
| 5-minute demo from DEMO_SCRIPT.md without notes                                                           | ⏳ the owner                                                                                                                                                                                                                                                                                                                                                                             |

Employer check (cmd and PowerShell; put the company name, and any internal product or client name, in
place of `NAME`):

```
git log -p --all -i -G "NAME" --oneline
git grep -i -n "NAME"
```

Both must print nothing.

## GitHub "About" (as set on 2026-11-30)

Description:

> Multi-tenant webhook delivery service in TypeScript: transactional outbox to Kafka, HMAC-signed
> at-least-once delivery, retries with jittered backoff on Redis, dead letters and replay, rate limits,
> circuit breakers, an SSRF guard, Prometheus metrics, chaos and load tests, and an AI debugging agent
> whose fixes a human approves.

Topics: `webhooks`, `kafka`, `postgresql`, `redis`, `typescript`, `nodejs`, `fastify`,
`transactional-outbox`, `circuit-breaker`, `rate-limiting`, `exponential-backoff`, `prometheus`,
`k6`, `standard-webhooks`, `multi-tenant`, `llm`, `tool-calling`, `ai-agent`.

## How to run the proofs again

```
docker compose up -d --wait
pnpm lint
pnpm typecheck
pnpm test
pnpm --filter web test
pnpm build
pnpm test:integration
pnpm test:e2e
pnpm eval
pnpm chaos:kill-worker
```

About 12 minutes in all on this laptop (most of it end-to-end tests and the chaos run).
