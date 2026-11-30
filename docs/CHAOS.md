# Chaos runs

Three scripts break one thing on purpose while webhooks are being delivered, then check that
HookRelay kept its promises (BUILD_SPEC 10.3). They are run by hand, not in CI.

```
docker compose up -d --wait
pnpm chaos:kill-worker      SIGKILL a worker while it has deliveries in flight
pnpm chaos:flush-redis      delete every Redis key while deliveries wait for a retry
pnpm chaos:restart-kafka    restart the Kafka container while events keep coming in
```

The same commands work in cmd, PowerShell and bash (they are Node scripts, not `make` targets). Each
run takes one to two minutes and ends with `PASS` (exit code 0) or `FAIL` and the list of broken
promises (exit code 1).

## How a run works

1. It starts its own api, mock receiver and workers as child processes, on a **fresh database
   `hookrelay_chaos`** (dropped and created again each run), its own Redis key prefix and its own
   consumer group. Dev and test data are never touched. The Redis flush deletes only the run's keys:
   to the apps that is the same as `FLUSHALL`, and other data on the same Redis survives.
2. It prints **what should happen** and why, before anything happens.
3. It waits until the consumer group is stable and has read everything on `deliveries.v1` (lag 0).
   The topic is shared, so the first run of a scenario (a new group starts at the oldest message) or a
   run after an aborted one first skips old messages that point at a dropped database. The skipped
   count is printed. Only then are events sent.
4. It sends events, injects the fault and waits until every delivery is `delivered` or `dead`.
5. It checks the database and the mock receiver.

`restart-kafka` restarts the Kafka container of the compose stack the brokers belong to
(`docker-compose.yml`, or `docker-compose.test.yml` when `KAFKA_BROKERS` points at port 59094;
`CHAOS_COMPOSE_FILE` overrides it). A `pnpm dev` worker on the same Kafka sees the outage too.

Keep the laptop awake and plugged in. A machine that goes to sleep freezes every process at once and
the timings mean nothing; the runner notices a gap of more than 10 s and marks the run invalid.

Timings are short so a run takes a minute, with the same code paths as production: lease 5 s, retry
base 1 s (cap 8 s), reconciler every 1 s, retry grace 3 s, pending grace 15 s, Kafka session timeout
10 s, breaker cool-down 3 s.

## What counts as PASS

- Every event the API accepted is in the database, with one delivery per endpoint.
- Every delivery ends `delivered` or `dead`.
- **No duplicates in `delivery_attempts`:** at most one successful attempt per delivery and round
  (none was sent twice by our own record), and the attempt rows number exactly 1..`attempt_count`
  (none lost, none counted twice). `UNIQUE (delivery_id, attempt_no)` already forbids two rows with
  one number; this checks the sequence.
- No attempt is left `in_flight` on a finished delivery.
- The mock receiver answered 2xx for exactly as many distinct webhook-ids as there are `delivered`
  rows.
- Plus one check per scenario (below).

The receiver **may** see the same `webhook-id` twice. Delivery is at-least-once: a worker can crash
after the receiver answered but before the result was recorded. That is why receivers dedupe
(docs/RECEIVER_GUIDE.md), and it is not counted as a failure.

The check itself is tested: `e2e/test/chaos.test.ts` (the verdict) and
`e2e/test/chaos-check.int.test.ts` (rows in the shape each bug would leave behind).

## Results

2026-11-30, code as in commit `16026f9` (worker with the fix from `a9c421a`). One Windows 11 laptop,
Docker Desktop, one Kafka broker, everything on the same machine. One run of each.

All three ran **on battery** (the Windows event log shows AC off from 11:51 to 13:40 local time; found
later, during the load test). That slows the CPU down, so the timings below are slower than on AC
power. The verdicts do not depend on speed: nothing lost, nothing sent twice. Since `1ba3f3b` the
runner keeps Windows awake while it runs.

| Run           | Fault                                                                   | Deliveries | Attempts                     | Kafka messages                            | Receiver              | Settled after the fault | Result   |
| ------------- | ----------------------------------------------------------------------- | ---------- | ---------------------------- | ----------------------------------------- | --------------------- | ----------------------- | -------- |
| kill-worker   | SIGKILL of worker A with 2 deliveries in flight                         | 300        | 300 success, 2 lease_expired | 616 (300 initial, 314 reconcile, 2 retry) | 302 requests, 300 ids | 53.1 s                  | **PASS** |
| flush-redis   | 13 keys deleted: 120 scheduled retries, 6 of 6 breakers open, 6 buckets | 120        | 30 http_error, 120 success   | 240 (120 initial, 120 reconcile)          | 150 requests, 120 ids | 12.8 s                  | **PASS** |
| restart-kafka | `docker compose restart kafka` (2.3 s; healthy again within 11.0 s)     | 480        | 480 success                  | 619 (480 initial, 139 reconcile)          | 480 requests, 480 ids | 43.7 s                  | **PASS** |

What each run showed:

- **kill-worker** (12 endpoints, receiver latency 300 ms, 25 events). Both deliveries orphaned by the
  kill were closed as `lease_expired` and delivered again; the receiver saw those two webhook-ids
  twice and deduped them. Nothing was sent twice by our own record, although the topic carried 616
  messages for 300 deliveries.
- **flush-redis** (6 endpoints answering 500, 20 events). After the flush, 120 `retrying` rows had no
  schedule entry. The reconciler re-enqueued each of them exactly once (120 `reconcile` messages, no
  `retry` message: the Redis schedule was gone, so every recovery came from PostgreSQL).
- **restart-kafka** (6 endpoints, 50 ms, 2 events per second for 40 s). Ingest answered `202` to all
  80 requests during the restart (p50 32 ms, p99 236 ms): it writes the event, its deliveries and the
  outbox rows in one PostgreSQL transaction and never talks to Kafka. The outbox backlog peaked at
  96 messages and drained once Kafka was back. Each of the 480 deliveries had one attempt.

## Findings

### 1. The reconciler multiplied messages under a backlog (bug #26, fixed in `a9c421a`)

The first kill-worker run was bigger than intended (240 events x 12 endpoints = 2,880 deliveries, a
queue of several minutes). In two minutes the reconciler wrote **17,095** `reconcile` messages for
those 2,880 deliveries.

Why: rule 3 ("pending for longer than the grace period, so its Kafka message was lost") cannot tell a
lost message from one that is still waiting its turn in a long queue. A re-enqueue moved the row's
timestamp to now, so each waiting row got a new copy every grace period, and the copies made the
queue longer still. Nothing broke (every copy was skipped by the status and lease checks; no run had
a double success), but it was pure load, and it grew with the backlog.

Fix (ADR-056): `deliveries.requeue_count` counts re-enqueues since a worker last took the row, and
each repeat waits twice as long (grace, 2x, 4x ... at most 32x). The first repair still comes after
one grace period, so the flush-redis recovery is as fast as before. A row that waits T seconds now
gets about log2(T / grace) copies instead of T / grace.

Same scenario (300 deliveries, about a minute of backlog), before and after the fix:

| Reconciler               | `reconcile` messages | Result |
| ------------------------ | -------------------- | ------ |
| before (as in `5ef4037`) | 455                  | PASS   |
| after (`a9c421a`)        | 314                  | PASS   |

The difference is small here because the backlog is short; it grows with the backlog. With the
default 2-minute grace and a one-hour backlog, a row got 30 copies before and gets 4 now. Copies are
not gone: the 15 s chaos grace still produces 314 for 300 deliveries. A rule that also looks at the
consumer group's lag would remove most of them (BACKLOG).

### 2. Old messages on the shared topic slowed runs down (bug #27, fixed in the scripts and e2e)

Every consumer group reads the whole shared `deliveries.v1`. The first kill-worker run was cut short
(finding 3) and left about 20,000 unread messages; the next run's workers had to skip them first (each
points at a dropped database), and that run looked mysteriously slow. A scenario's first run uses a
new group, which starts at the oldest message: 44,285 skipped in 87 s.

The chaos runner now waits until its group has lag 0 before it sends anything. The e2e suites had the
same weakness: right after the chaos runs (about 50,000 messages) the retries suite's worker spent its
whole first test skipping and timed out. Each suite now waits too (`88a892a`). This is probably also
the cause of the two unexplained retries.e2e timing failures noted in BACKLOG, but that is not proven.

### 3. A laptop that sleeps is not a HookRelay fault

The first kill-worker run froze for 16 minutes. The Windows event log shows Modern Standby from
11:51:49 to 12:08:32 local time (Kernel-Power events 506 and 507). One HTTP attempt "took" 975 s, the
Kafka client left its group (max poll interval exceeded) and everything carried on after wake-up: the
attempt was recorded as a timeout and retried. The runner now detects such a gap.

### 4. Observed, not fixed

- **Takeover after a crash took about 36 s, not the 10 s session timeout.** After the kill, worker B
  delivered one message at a time until A's partitions reached it. Likely cause: the rebalance waits
  until B has processed the messages it had already fetched, at 300 ms each. Not measured yet
  (BACKLOG).
- **One partition delivers one message at a time** (the key is the endpoint, BUILD_SPEC 5.12), so a
  partition with a 300 ms receiver moves about 3 deliveries per second. A first restart-kafka run at
  10 events per second x 6 endpoints (60 deliveries per second) outran two workers (about 22 per
  second): its long tail measured the load, not the outage, so the rate was lowered to 2 events per
  second. The load test (docs/PERF.md) measures throughput properly.

## What these runs do not prove

- One laptop, one broker, one PostgreSQL. No network partitions, no PostgreSQL failover, no lost disk.
- The Kafka restart keeps its data (the container is restarted, not recreated). A broker that loses
  messages is what reconciler rule 3 is for; that path has an integration test, not a chaos run.
- One run each; timings change from run to run.
