# Performance: load test

> **A single-laptop run, not a production benchmark.** k6, PostgreSQL, Kafka, Redis and the apps all
> share one machine, and the data stores run inside Docker Desktop's VM. The numbers describe this
> machine with this configuration. Only numbers in this file may be quoted (BUILD_SPEC 1.1, 10.4).

## Summary (2026-11-30, two valid runs on AC power: run 3 and run 5)

- **Ingest was never the bottleneck.** k6 sent up to 384-387 events per second; up to 200 events/s
  `POST /v1/events` answered in p50 4-7 ms and p99 at most 15 ms. 0 of 46,397 requests failed.
- **End-to-end at 25 events/s** (event accepted → receiver answered 2xx, from PostgreSQL): **p50
  0.40-0.45 s, p99 0.85-1.11 s.** Most of it is the outbox relay's poll (up to 500 ms) and the
  receiver's 50 ms.
- **Delivery throughput was 30-63 deliveries per second** with two workers and receivers that take
  50 ms. It depends on how the 24 endpoints happen to spread over the two workers (below). Above it,
  events wait in Kafka and end-to-end latency is that wait: minutes at 400 events/s.
- **Nothing was lost:** every delivery of every run arrived. Where the attempts were counted (runs
  1, 2, 5: 54,982 deliveries), each delivery had exactly one attempt.

## Machine

- Intel Core i7-14650HX, 24 logical cores, 15.7 GiB RAM, Windows 11 Home, Node.js 24.11.0.
- Docker Desktop 28.5.1; its VM has 24 CPUs and 7.6 GiB. PostgreSQL 18.7, Redis 8.10.3 and one Kafka
  4.3.2 broker (KRaft, no replication) from `docker-compose.yml`; `deliveries.v1` has 6 partitions.
- **Power matters:** runs 1 and 2 ran on battery, where Windows slows the CPU down (ingest p99 at 25
  events/s: 137-284 ms on battery, 9-10 ms on AC). Since `6a624fa` every run records AC or battery
  after each step; since `1ba3f3b` it keeps Windows awake (Modern Standby also starts on AC power
  when the screen times out).

## Command

```
docker compose up -d --wait
pnpm loadtest
```

About 12 minutes. `pnpm loadtest` builds the apps, then `loadtest/run.ts` starts everything and runs
k6 once per step; `loadtest/ingest.js` is the k6 script. Results land in `loadtest/results/` (not
committed). Options: `pnpm loadtest -- --steps=25,50 --duration=30 --endpoints=24 --workers=2`.

## Setup

- **The compiled apps** (`dist/`, plain `node`) on a fresh database `hookrelay_load`: one api, two
  workers, one mock receiver that answers `200` after 50 ms.
- **24 endpoints; one event = one delivery** (endpoint i subscribes to `load.i` only). Their rate limit
  is raised to 1000/s: the test measures HookRelay, not the per-endpoint limiter (10/s by default).
- **Production defaults**, except `LOG_LEVEL=warn` (the harness reads every log line of its child
  processes on the same CPU) and a Kafka session timeout of 10 s. In particular the outbox relay
  polls every 500 ms when it finds less than a full batch.
- **k6 2.4.0** (Docker image `grafana/k6`), `constant-arrival-rate` executor: an open model that starts
  the target number of requests every second whatever the server does (up to 400 virtual users). One
  run per step, 30 s each: 25, 50, 100, 200, 400 events per second. Before them, an unmeasured warm-up
  (20/s for 15 s) and `GET /healthz` at 50/s, which measures the Docker-to-host hop on its own.
- **Between steps the runner waits until every delivery has arrived**, so each step's latency is its
  own.
- **End-to-end latency comes from PostgreSQL:** `delivered_at - events.created_at`, both written with
  the database clock. Percentiles with `percentile_cont`.

How to read the tables: _Sent/s_ is the rate k6 achieved; _Failed_ counts answers of 400 or more and
requests without an answer within 10 s; _Delivered_ is delivered rows / all rows of the step;
_Delivered/s_ is delivered rows per second from the step's first event to its last delivery; _Drain_
is the time from the step's last event to its last delivery.

## Results on AC power

### Run 5: 08:37 UTC, commit `1ba3f3b`, AC throughout, kept awake, valid

`GET /healthz` at 50/s (the Docker-to-host hop): p50 1.0 ms, p95 1.5 ms, p99 1.8 ms.

| Target events/s | Sent/s | Ingest p50 / p95 / p99 (ms) | Failed |     Delivered |  E2E p50 / p95 / p99 (s) | Delivered/s | Drain (s) |
| --------------: | -----: | --------------------------: | -----: | ------------: | -----------------------: | ----------: | --------: |
|              25 |   24.3 |             6.6 / 8.2 / 9.4 |      0 |     750 / 750 |       0.45 / 0.62 / 1.11 |        23.8 |       0.6 |
|              50 |   48.9 |           6.0 / 11.7 / 14.5 |      0 |   1501 / 1501 |     4.70 / 12.11 / 13.93 |        33.3 |      14.3 |
|             100 |   98.2 |             5.3 / 6.3 / 7.2 |      0 |   3001 / 3001 |    15.43 / 51.92 / 56.21 |        33.9 |      58.1 |
|             200 |  194.4 |             4.3 / 5.6 / 7.2 |      0 |   6001 / 6001 |  40.91 / 142.75 / 151.12 |        32.4 |     154.4 |
|             400 |  384.4 |         4.2 / 108.7 / 293.7 |      0 | 11889 / 11889 | 100.60 / 330.12 / 351.11 |        30.7 |     355.8 |

k6 could not start 112 of the 400/s step's requests (all virtual users busy). 23,442 attempts for
23,442 deliveries, all successful; HTTP time of an attempt p50 63 ms, p99 66 ms.

### Run 3: 08:14 UTC, commit `ef8d522`, AC throughout, valid

`GET /healthz` at 50/s: p50 0.8 ms, p95 1.1 ms, p99 1.3 ms.

| Target events/s | Sent/s | Ingest p50 / p95 / p99 (ms) | Failed |     Delivered | E2E p50 / p95 / p99 (s) | Delivered/s | Drain (s) |
| --------------: | -----: | --------------------------: | -----: | ------------: | ----------------------: | ----------: | --------: |
|              25 |   24.3 |             6.1 / 7.8 / 9.2 |      0 |     751 / 751 |      0.40 / 0.58 / 0.85 |        24.0 |       0.4 |
|              50 |   48.5 |             5.9 / 7.0 / 8.2 |      0 |   1501 / 1501 |      0.47 / 0.63 / 1.01 |        47.7 |       0.6 |
|             100 |   97.1 |             5.3 / 6.3 / 7.3 |      0 |   3001 / 3001 |    3.67 / 15.11 / 16.23 |        62.9 |      16.9 |
|             200 |  194.4 |             4.3 / 5.5 / 6.5 |      0 |   6001 / 6001 |   27.94 / 67.10 / 72.61 |        57.2 |      74.1 |
|             400 |  387.1 |             4.3 / 5.9 / 7.2 |      0 | 12001 / 12001 | 81.24 / 184.39 / 199.56 |        51.3 |     202.8 |

The laptop entered Modern Standby at 08:20:21 UTC (screen timeout), during the drain of the 400/s
step; no process was frozen (no gap of 10 s), but that step's _Delivered/s_ may be low. The other
steps ended before it.

## Other runs (not used for the summary)

| Run | Time (UTC) | Commit                   | Why not                                                                                                                                                                                                                                                                                            |
| --- | ---------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 07:46      | `cb8525e`                | **Battery.** Ingest 13 ms p50 but p99 284-825 ms up to 100/s; 139 and 316 events/s sent at 200 and 400. Delivery 29-33/s. All 20,183 deliveries arrived, one attempt each.                                                                                                                         |
| 2   | 08:00      | `cb8525e` (+ docs edits) | **Battery, about 30% charge.** Slower still: 89 and 82 events/s sent at 200 and 400; 68 requests failed at 200/s (status not recorded then, nothing stored for them; likely the API's database pool: 10 connections, 5 s wait). All 11,357 deliveries arrived, one attempt each.                   |
| 4   | 08:22      | `ef8d522`                | **Invalid:** the machine was suspended for 81 s in the 100/s step (Modern Standby on AC, 08:20:21-08:26:21 UTC). Steps outside it agree with run 3: 25/s e2e p50 0.42 s, p99 0.91 s; 400/s ingest p99 7.3 ms. 6 attempts failed during the freeze and were retried; all 23,553 deliveries arrived. |

## What the numbers say

1. **Ingest scales past what delivery can do.** The API writes the event, its delivery and an outbox
   row in one PostgreSQL transaction and answers `202`; it never waits for Kafka or the receiver. On
   AC it answered 200 events/s at p99 7 ms. At 400/s run 3 stayed at p99 7 ms and run 5 rose to 294 ms.
2. **Delivery is the bottleneck, and its throughput depends on the key spread.** Within a step, all
   endpoints handled by the same worker finished within a second of each other, and there were exactly
   two groups (run 5, 400/s step: 7 endpoints done after 117 s, the other 17 after 386 s). So one worker
   moved about 22-30 deliveries per second whatever it had, and total throughput was decided by the
   busier worker: about 33/s in run 5, where one worker got 17 of the 24 endpoints; about 60/s in run 3,
   which fits an even spread (its per-endpoint data was not kept). Run 1 also showed exactly two groups
   (13 and 11 endpoints). Likely cause: the Kafka client (Confluent's KafkaJS-compatible API) feeds all
   partitions of a worker from one shared message cache, refilled one fetch at a time, so they advance
   together. Not verified in the client's code beyond that.
3. **Where a delivery's time goes:** the HTTP call is 63 ms (the receiver waits 50 ms). Each delivery
   also makes about 15 sequential PostgreSQL and Redis round trips (measured on this machine: a `SELECT 1`
   p50 1.2 ms, a 3-statement transaction p50 3.9 ms, a Redis call p50 1.1 ms) and commits its Kafka
   offset. Per worker that adds up to the 22-30 deliveries per second seen.
4. **Above capacity, latency is queueing.** At 50 events/s run 3 kept up (e2e p99 1.0 s) and run 5 did
   not (capacity 33/s: p99 14 s). At 400 events/s the last events waited 3-6 minutes, and nothing was
   lost or delivered twice.
5. **The reconciler's backoff helped in the long drains.** Rows still pending after 2 minutes look like
   lost messages and get one copy (5,970 copies for 23,442 deliveries in run 5); with ADR-056 the next
   copy would come only after 6 minutes, before it every 2 minutes.

## What would raise delivery throughput (not done)

- More partitions than workers times concurrency, and more workers: keys spread more evenly, and each
  worker gets more independent work (backlog: test the client's per-partition behaviour, `eachBatch`).
- Commit Kafka offsets per batch instead of per message (BACKLOG, ADR-024).
- Fewer round trips per delivery: one transaction for claim and event load, pipelined Redis calls.
- For latency at low load: a shorter outbox poll, or `LISTEN/NOTIFY` to wake the relay.

## What this does not prove

- Production behaviour. One laptop, Docker Desktop networking, a single Kafka broker without
  replication (no `acks=all` cost), one PostgreSQL without a replica.
- Slow or failing receivers: every answer here was `200` after 50 ms, so no retries, no breakers.
- Long runs: 30-second steps, no soak test (memory, table growth, vacuum, hours of traffic).
- Fan-out: one delivery per event; an event for many endpoints writes more rows per request.
- Run-to-run variance is large (throughput 33 vs 63 per second on the same commit and power).

## Numbers that may be quoted

Only these, with "on a laptop" and the context in this file:

- Ingest: up to about 200 events/s with p99 under 15 ms (k6, open model; two runs on AC).
- End-to-end at 25 events/s with 50 ms receivers: p50 about 0.4 s, p99 about 1 s.
- No delivery lost in five load test runs (about 100,000 deliveries).
