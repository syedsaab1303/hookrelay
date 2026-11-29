# Metrics and alerts

What HookRelay exposes to Prometheus (BUILD_SPEC section 9), what each metric means, and the alert I
would set on it. Code: `packages/core/src/metrics.ts` (definitions), `apps/worker/src/metrics.ts`
(what the worker counts and measures), `infra/prometheus/alerts.yml` (the rules). Decisions: ADR-055.

## Where to look

| Process | Endpoint                        | Env variable          |
| ------- | ------------------------------- | --------------------- |
| api     | `http://127.0.0.1:9464/metrics` | `API_METRICS_PORT`    |
| worker  | `http://127.0.0.1:9465/metrics` | `WORKER_METRICS_PORT` |

Both are separate from the public API (port 3000) and bind to `METRICS_HOST` (default `127.0.0.1`).
Prometheus runs in compose (`http://127.0.0.1:9090`), scrapes both every 15 s through
`host.docker.internal`, and loads the alert rules. Status → Targets shows `api` and `worker` as up;
Alerts shows each rule. There is no Alertmanager in dev, so alerts are visible in the UI only.

```
curl.exe http://127.0.0.1:9465/metrics
```

## The metrics

| Metric                                        | Type      | Labels    | Measured where                                                     |
| --------------------------------------------- | --------- | --------- | ------------------------------------------------------------------ |
| `hookrelay_ingest_requests_total`             | counter   | status    | api, every answer to `POST /v1/events` (rejected ones too)         |
| `hookrelay_ingest_duration_seconds`           | histogram |           | api, same requests                                                 |
| `hookrelay_delivery_attempts_total`           | counter   | outcome   | worker after each attempt; reconciler for `lease_expired`          |
| `hookrelay_delivery_attempt_duration_seconds` | histogram | outcome   | worker, the HTTP call                                              |
| `hookrelay_delivery_e2e_seconds`              | histogram |           | worker, `delivered_at - events.created_at` from PostgreSQL         |
| `hookrelay_deliveries_dead_total`             | counter   |           | worker (last attempt) and reconciler (expired lease, last attempt) |
| `hookrelay_deferrals_total`                   | counter   | reason    | worker: `breaker_open`, `rate_limited`, `secret_unavailable`       |
| `hookrelay_retry_queue_depth`                 | gauge     |           | worker at scrape time: `ZCARD retry:schedule`                      |
| `hookrelay_retry_lag_seconds`                 | gauge     |           | worker at scrape time: now minus the lowest score, 0 if none due   |
| `hookrelay_outbox_unpublished`                | gauge     |           | worker at scrape time: count of unpublished outbox rows            |
| `hookrelay_outbox_oldest_age_seconds`         | gauge     |           | worker at scrape time: age of the oldest unpublished row           |
| `hookrelay_breakers_open`                     | gauge     |           | worker at scrape time: endpoints whose breaker is not closed       |
| `hookrelay_reconciled_total`                  | counter   | reason    | reconciler: `expired_lease`, `overdue_retry`, `stale_pending`, ... |
| `hookrelay_redis_fail_open_total`             | counter   | component | worker: `breaker`, `rate_limiter`, `retry_schedule`                |
| `hookrelay_agent_runs_total`                  | counter   | status    | api, when an agent run's loop ends                                 |
| `hookrelay_llm_tokens_total`                  | counter   | direction | api, `input` (cached input included) and `output`, per run         |
| `nodejs_*`, `process_*`                       | various   |           | both: event loop lag, heap, GC, CPU, open handles                  |

Three rules shape the list:

- **No ids in labels.** Every distinct label value is a new time series. A `tenant_id` or
  `endpoint_id` label would grow without bound with the customers (a cardinality explosion). Labels
  only take a small fixed set of values; a unit test fails if any metric gets another label.
  Per-endpoint detail is in `GET /v1/endpoints/:id/health` and in PostgreSQL.
- **Queue gauges are measured, not tracked.** Every scrape reads PostgreSQL and Redis (once for all
  five gauges), so a restart or a second worker cannot make them drift. Every worker reports the same
  value: queries use `max()`. A value that cannot be read (database or Redis down) is `NaN`, not 0,
  because 0 would look healthy during an outage.
- **Known label values start at 0.** prom-client creates a labelled series on its first increment. On
  the dev stack, 20 successful attempts happened before the first scrape, the `success` series was
  born at 20, and `rate()` could not see that increase: the failure ratio looked like 100% and an alert
  went pending. Now every known outcome, reason, status and component exists at 0 from startup.

## What I would alert on (`infra/prometheus/alerts.yml`)

| Alert                              | Rule (short)                                       | Why it matters                                                                                          |
| ---------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `HookRelayTargetDown`              | `up{job=~"api\|worker"} == 0` for 2 m              | No metrics at all: the process is dead or misconfigured.                                                |
| `HookRelayOutboxStuck`             | oldest unpublished outbox row > 60 s for 2 m       | Accepted events are not reaching Kafka (Kafka down, or no relay running). Nothing is lost, all is late. |
| `HookRelayRetryLag`                | retry lag > 60 s for 5 m                           | Due retries wait: the scheduler is down or cannot keep up.                                              |
| `HookRelayDeliveryLatencyHigh`     | p95 of `delivery_e2e_seconds` > 5 min for 15 m     | The customer-visible symptom: webhooks arrive late. A ticket, because one slow customer can cause it.   |
| `HookRelayAttemptFailureRatioHigh` | more than half of attempts fail for 15 m           | One bad endpoint is normal; most of them failing at once points at us (egress, DNS, a bad deploy).      |
| `HookRelayDeadLetters`             | any increase of `deliveries_dead_total` in 1 h     | Each dead delivery needs a human: fix the endpoint, then replay.                                        |
| `HookRelayRedisFailOpen`           | any fail-open for 5 m                              | Delivery continues, but rate limits and breakers are off (ADR-038).                                     |
| `HookRelayIngestErrors`            | any 5xx from `POST /v1/events` for 5 m             | Producers cannot hand us events. 4xx are their mistakes and are not alerted.                            |
| `HookRelayManyBreakersOpen`        | more than 10 open breakers for 10 m                | Usually customers, but many at once is worth a look.                                                    |
| `HookRelayQueueMetricsUnknown`     | `outbox_unpublished != outbox_unpublished` for 5 m | `NaN != NaN` is true: the worker cannot read its queues.                                                |
| `HookRelayEventLoopLag`            | event loop p99 lag > 0.5 s for 5 m                 | The process is too busy to run timers (leases, polls) on time.                                          |
| `HookRelayAgentRunsFailing`        | more than 3 failed or limited agent runs in 1 h    | Provider errors or budgets; not urgent, the agent only advises.                                         |

Thresholds are starting points for a small deployment. With real traffic I would tune them from a
few weeks of data and turn the main ones into SLOs (for example "99% of events delivered within 60 s
when the receiver is healthy").

## Proof (dev machine, 2026-11-30)

`pnpm dev`-like run (api, worker, mock receiver, compose Prometheus), demo tenant from `pnpm seed`,
`beta` hook set to `fail_500`, 20 `order.created` events (each to `alpha` and `beta`):

- api `/metrics`: `hookrelay_ingest_requests_total{status="202"} 20`, `{status="401"} 1` (one request
  without a key).
- worker `/metrics`: 20 `success` attempts (alpha), 6 `http_error` (beta) before its breaker opened,
  then `hookrelay_breakers_open 1` and 40 `breaker_open` deferrals without any further attempt; average
  event-to-delivered time 0.39 s.
- Prometheus: targets `api`, `worker`, `prometheus` all `up`; 12 rules loaded (`promtool check config`
  passes); `sum by (outcome) (hookrelay_delivery_attempts_total)` returns the same numbers.
- 22 `secret_unavailable` deferrals and 22 `overdue_retry` repairs came from old test rows in the dev
  database whose secrets cannot be decrypted (known, see the session notes); a fresh database has none.

## What the metrics do not show

- Anything per tenant or per endpoint (by design, see above).
- Whether the customer's server processed a webhook: only that it answered 2xx.
- The worker's in-memory state between scrapes (15 s resolution).
