# Demo script (5 minutes)

A live demo of HookRelay on your laptop: what to do, what to show and what to say at each step. Every
step was run on the dev stack on 2026-11-30; the timings below come from that run.

## 10 minutes before

1. Plug the laptop in and keep the lid open (on battery Windows slows the CPU down, and a sleeping laptop
   freezes everything).
2. Start Docker Desktop, then in the `hookrelay` folder (cmd or PowerShell):

   ```
   docker compose up -d --wait
   pnpm migrate
   pnpm dev
   ```

3. **Demo retry profile.** With the defaults a failing delivery takes hours to become a dead letter. For
   the demo, add these three lines to `.env` **before** `pnpm dev` (remove them afterwards):

   ```
   RETRY_BASE_MS=1000
   RETRY_CAP_MS=20000
   RETRY_MAX_ATTEMPTS=6
   ```

4. In a second terminal: `pnpm seed`. Keep its output open: it prints one API key per role (admin,
   operator, viewer, ingest) and gives the mock receiver the signing secrets of the two demo endpoints,
   `alpha` (every event) and `beta` (`order.created`, `order.paid`).
5. Open four browser tabs:
   - the dashboard, http://127.0.0.1:5173 (sign in with the **admin** key),
   - the mock receiver, http://127.0.0.1:4000 (it plays the customer's server),
   - Prometheus, http://127.0.0.1:9090,
   - the README on GitHub (the architecture diagram).
6. Warm-up: **Events → Send event** once (`order.created`) and check that both deliveries are
   `delivered`. If you ran `pnpm loadtest`, `pnpm test:e2e` or a chaos script earlier, the dev worker
   first skips the messages they left on the shared Kafka topic (20 seconds to a few minutes; deliveries
   stay `pending` meanwhile). Wait until this event is delivered.

If you restart `pnpm dev`, the mock receiver forgets the secrets and modes: run `pnpm seed` again.

## The 5 minutes

### 0:00 What it is (README diagram)

> "HookRelay delivers webhooks for many tenants, like Stripe or GitHub do for their customers. A producer
> sends an event; HookRelay signs it, delivers it to every subscribed endpoint, retries with backoff,
> protects slow receivers, and never loses it. PostgreSQL is the source of truth; Kafka only carries
> pointers to rows."

### 0:30 Happy path

- **Do:** Dashboard → **Events** → **Send event**, type `order.created`, any payload.
- **Show:** the event's two deliveries are `delivered` with one attempt each. On the receiver tab: two
  requests, the same `webhook-id` (`msg_<event id>`), signature **ok**.
- **Say:** "The API wrote the event, its deliveries and an outbox row in one transaction and answered 202. The outbox relay published a pointer to Kafka, a worker claimed the delivery with a lease, signed
  the exact bytes it sent, and recorded the attempt."

### 1:00 The receiver fails

- **Do:** Receiver tab → set hook **beta** to `fail_500`. Dashboard → **Send event** `order.created`.
- **Show:** **Deliveries** → open the `beta` delivery: status `retrying`, the attempt timeline growing (1,
  2, 4, 8 seconds apart, with jitter) and **Why delayed?**. After five failures the endpoint's circuit
  breaker opens: the next attempt waits for its cool-down instead of hammering a dead server.
- **Say:** "Exponential backoff with equal jitter, so receivers that fail together don't get retried
  together. The breaker defers deliveries without using an attempt; after the cool-down exactly one
  probe goes through."

### 2:00 Dead letter and replay

- **Show:** after about 50 seconds (6 attempts) the delivery is `dead` and listed under **Dead letters**.
- **Do:** Receiver tab → set **beta** back to `ok`. Dashboard → the dead delivery → **Replay**.
- **Show:** it becomes round 2 and waits: the breaker opened again at the sixth failure and lets the
  next attempt through only after its cool-down (about 50 seconds in our run). Go to the next step
  meanwhile and come back: attempt 7, round 2, `200`.
- **Say:** "A replay starts a new round with a fresh retry budget and keeps the history. The webhook-id
  stays the same, so a receiver that already processed it can ignore the copy."

### 2:45 Roles (RBAC)

- **Do:** **Sign out**, sign in with the **viewer** key.
- **Show:** the same screens, but no Replay, Pause or Send buttons. Then, from a terminal, the same
  replay with the viewer key:

  ```
  curl.exe -X POST -H "Authorization: Bearer <viewer key>" http://127.0.0.1:3000/v1/deliveries/<delivery id>/replay
  ```

  It answers **403**.

- **Say:** "Hiding a button is convenience. The API checks the role on every request, and every query
  is scoped to the tenant of the key: another tenant's ids simply don't exist (404)."

### 3:30 AI debugging agent (optional: needs `LLM_API_KEY`, costs about a cent)

- **Do:** sign in again as **operator**. Set **beta** to `fail_500` and send two or three events. Then
  **Endpoints** → **beta** → **Diagnose with AI**.
- **Show:** the steps appear live (the read tools it calls), then the diagnosis: category, evidence ids,
  next steps. If it proposes an action (pause, replay), it waits under **AI agent** for a human:
  **Approve** or **Reject**.
- **Say:** "The model only reads metadata through tools scoped to my tenant, never payloads. It can only
  propose; a human approves, and the action runs with the approver's role, so the agent can't do what
  the user couldn't. 17 eval scenarios check it, including prompt injection from the receiver's text."

Without a key the dashboard says the agent is not configured; skip this step.

### 4:15 Metrics and proof

- **Do:** Prometheus tab → **Graph**: `sum by (outcome) (hookrelay_delivery_attempts_total)`; then
  **Status → Targets** (api and worker are up) and **Alerts**.
- **Say:** "Counters, gauges and histograms with fixed labels only, no tenant ids. The alerts watch what
  hurts customers: the outbox not draining, retries running late, p95 end-to-end latency, Redis fail-open.
  Beyond the tests, chaos scripts kill a worker, flush Redis and restart Kafka mid-delivery, and a k6
  load test is in PERF.md, with what it does not prove."

### 4:45 Limits (say them before you're asked)

> "Single-node Kafka and Postgres in dev, API-key auth only, no per-endpoint ordering guarantee,
> one region, and when Redis is down protection fails open. On my laptop, delivery tops out at 30 to 60
> per second with two workers; I know where the time goes and what I'd change."

## If something goes wrong

| What you see                            | Why                                                          | Fix                                          |
| --------------------------------------- | ------------------------------------------------------------ | -------------------------------------------- |
| Deliveries stay `pending`               | the dev worker is still skipping old messages from test runs | wait; or restart `pnpm dev` and wait 20-60 s |
| Receiver shows signature `no_secret`    | the receiver restarted and forgot the secrets                | `pnpm seed` again                            |
| A failing delivery never becomes `dead` | the demo retry profile is not in `.env`                      | add the three lines, restart `pnpm dev`      |
| Dashboard login fails                   | wrong key, or the API is not running                         | `curl.exe http://127.0.0.1:3000/healthz`     |
| Port 8080/6379 busy                     | another program                                              | see the README ("Port already in use?")      |
