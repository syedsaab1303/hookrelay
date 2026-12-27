# Deploying HookRelay on one server

The whole stack on one Linux server with Docker Compose, behind Caddy (HTTPS). Made for a public
demo, not for production traffic (ADR-059). Cloud deployment is a non-goal of BUILD_SPEC 1.1; this
is the smallest setup that gives a live link.

```
Browser ──https://<your-domain>──► server (Ubuntu, ports 80/443 only)
                                       │
                                     Caddy (Let's Encrypt certificate, renewed by itself)
                                       ▼
                                     web (nginx: dashboard, /v1 → api)
                                       ▼
                 api ──► PostgreSQL ◄── worker ──► mock-receiver
                         Kafka, Redis, Prometheus          (all on the Docker network)
```

| Public                                             | Server-only (SSH tunnel)                          | Not reachable at all                    |
| -------------------------------------------------- | ------------------------------------------------- | --------------------------------------- |
| dashboard and API on 80/443 (both need an API key) | mock receiver control page (no login), Prometheus | PostgreSQL, Redis, Kafka, metrics ports |

Files: `Dockerfile` (one image for api, worker and mock receiver), `web/Dockerfile`,
`docker-compose.prod.yml`, `infra/caddy/Caddyfile`, `infra/prometheus/prometheus.prod.yml`,
`scripts/deploy/` (`setup-server.sh`, `init-env.sh`, `prod.sh`).

**Tested on a real server (2026-12-04, the live demo):** AWS EC2 c7i-flex.large in Sydney, Ubuntu
24.04.5. `setup-server.sh` left the firewall alone and added 2 GB of swap; the first `up -d --build`
built the images in 68 seconds; every service was healthy or running, and `migrate` and
`kafka-init` exited with 0; Caddy got its Let's Encrypt certificate by itself and `http://`
redirects to `https://` (308). An event sent with the ingest key reached both endpoints on the
first attempt. From the internet, a viewer key reads (200) while replay, pause, sending events and
listing keys answer 403, and ports 3000, 4000, 5432, 6379, 9090 and 9092 do not answer. Earlier
(2026-12-01) the same stack ran on a laptop with `SITE_ADDRESS=:80` (data kept across `down`/`up`),
and the image builds for ARM64.

## 1. The server: AWS EC2 on the Free plan (about 1 hour)

Any Ubuntu 24.04 machine with 2 CPUs and 4 GB RAM or more works; the stack needs about 2-3 GB.
Section 1b covers Oracle Cloud.

**What a new AWS account gives (checked 2026-12-04).** Since September 2026 most new sign-ups get
a simpler account: sign-in with an AWS Builder ID (or Google, GitHub, Apple, Amazon), **no card**,
and a **project** (an AWS account of its own, managed at settings.aws.com) on the **Free plan**:
USD 100 in credits (up to USD 100 more for small activities) for 6 months or until the credits are
used up. Without a card nothing can be charged; when the plan ends the project is paused and AWS
keeps the data for 90 days. Two limits matter here:

- **The Region comes from the country of your address**, and there are only three: US East (Ohio),
  Europe (Stockholm), Asia Pacific (Sydney). From India it is **Sydney**, about 150 ms further than
  Mumbai, which a demo does not notice. Any other Region needs the Paid plan plus "advanced
  features", and neither can be undone.
- **Spend limits need the Paid plan.** On the Free plan, the "EC2 cost" panel on the EC2 dashboard
  and Settings → Billing show the credits and the days left.

The free-tier types with 4 GB or more are **c7i-flex.large** (2 vCPUs, 4 GB) and m7i-flex.large
(8 GB), and they use credits at the normal price: c7i-flex.large in Sydney is USD 0.11072 an hour
(the launch page shows it), about USD 87 a month with the public IPv4 address and a 20 GB disk. USD
100 lasts about 5 weeks day and night, so **stop the instance when the demo is not needed** (then
only the disk counts). An account made the older way (with a card and a Region selector) works the
same from step 4: choose the Free plan, add a budget alert first, and pick the nearest Region.

1. **Account:** aws.amazon.com/free → create an account. Turn on MFA: settings.aws.com → Manage
   security and sign-in → Security → Register device (or 2-step verification on the Google or
   GitHub account you sign in with).
2. **Check the plan:** Console Home → Manage billing: Free plan, credits, days left.
3. **Open EC2** (search "EC2" in the console). A page for another Region says "Region ...
   unavailable": choose **Return to** your project's Region. Do not activate advanced features.
4. **SSH key** (on your computer, cmd or PowerShell; an existing ED25519 key works too):
   `ssh-keygen -t ed25519 -f "C:\Users\<you>\.ssh\hookrelay"`
   The file without `.pub` is your private key: never share it. EC2 → Key pairs → Actions →
   **Import key pair** → name `hookrelay` → paste the one line of the `.pub` file (`type` shows it).
5. **Instance:** EC2 → Launch instance. Name `hookrelay`; image **Ubuntu Server 24.04 LTS**,
   **64-bit (x86)**; type **c7i-flex.large** ("Free tier eligible"); key pair `hookrelay`; leave
   "default AWS service access" off. Network settings: auto-assign public IP **Enable**, create a
   security group with **SSH from My IP**, **HTTPS from the internet** and **HTTP from the
   internet** (the warning about 0.0.0.0/0 is about those two, on purpose). Storage **20 GiB gp3**.
   Launch; when the state is Running and the status checks pass, note the **Public IPv4 address**.
6. **Domain:** for a free one, duckdns.org → sign in → create a subdomain (for example
   `hookrelay-demo`) → put the server's public IP → update. Check with
   `nslookup hookrelay-demo.duckdns.org`. Any domain with an A record to the IP works.

The public IP stays the same across reboots but **changes when the instance is stopped and
started**: then update the DuckDNS record. A stopped instance uses no instance hours, but its disk
still counts.

### 1b. Oracle Cloud Always Free instead (no cost, if it has capacity)

Oracle's Always Free Ampere A1 allowance (2 OCPUs, 12 GB in 2026) costs nothing, but creating it
often fails with "Out of capacity" for days (2026-12: Mumbai). Account at oracle.com/cloud/free (the
home region cannot be changed later); upgrade to Pay As You Go so idle instances are not reclaimed.
Create a VCN with the VCN Wizard ("Create VCN with Internet Connectivity") and add ingress rules for
TCP 80 and 443 from `0.0.0.0/0` to its default security list. Then Compute → Instances → Create
instance: **Canonical Ubuntu 24.04**, shape **VM.Standard.A1.Flex** with 2 OCPUs and 12 GB, that VCN's
public subnet, a public IPv4 address, your `.pub` key. Continue with step 1.6 and section 2.

## 2. Set up the server (10 minutes)

```
ssh -i "C:\Users\<you>\.ssh\hookrelay" ubuntu@<public-ip>
git clone https://github.com/syedsaab1303/hookrelay.git
cd hookrelay
bash scripts/deploy/setup-server.sh
exit
```

`setup-server.sh` opens ports 80 and 443 in the server's own firewall where that firewall rejects
them (Oracle's Ubuntu images allow only SSH there, on top of the security list; AWS images have no
such rules, the security group decides), adds a 2 GB swap file when the server has less than 6 GB
of memory, installs Docker Engine and the Compose plugin from Docker's repository, and lets your
user run docker. Log in again so that applies.

## 3. Configure and start (10-15 minutes, mostly the first build)

```
ssh -i "C:\Users\<you>\.ssh\hookrelay" ubuntu@<public-ip>
cd hookrelay
bash scripts/deploy/init-env.sh hookrelay-demo.duckdns.org
bash scripts/deploy/prod.sh up -d --build
bash scripts/deploy/prod.sh ps -a
```

- `init-env.sh` writes `.env.prod` with fresh random secrets (readable by you only, ignored by git).
  **Copy it somewhere safe** (from your computer:
  `scp -i "C:\Users\<you>\.ssh\hookrelay" ubuntu@<public-ip>:hookrelay/.env.prod <a private folder>`):
  without its `SECRET_ENC_KEY` the stored signing secrets cannot be decrypted. It refuses to
  overwrite an existing file.
- The first build takes a few minutes (68 seconds on a c7i-flex.large). `ps -a` should show
  `migrate` and `kafka-init` exited (0) and the others running; `api`, `postgres`, `redis` and
  `kafka` become `healthy`. Without `-a`, `ps` hides the finished one-shot jobs.
- Caddy asks Let's Encrypt for a certificate as soon as the domain points here and port 80 is open:
  `bash scripts/deploy/prod.sh logs caddy | grep -i "certificate obtained"`.

## 4. Demo data

```
bash scripts/deploy/prod.sh run --rm api node apps/api/dist/cli/seed.js
```

It creates a demo tenant, one API key per role and two endpoints (`alpha`, `beta`) on the internal
mock receiver, and prints the keys **once**. Keep the **admin** key private. The **viewer** key is
read-only and can go in the README so visitors can sign in to the dashboard.

## 5. Check it

- `https://<your-domain>` shows the dashboard with a padlock; sign in with the viewer key.
- Send an event with the **ingest** key from your computer. With the JSON in a file the same line
  works in cmd and PowerShell: save `{"type":"order.created","payload":{"order_id":"ord_1"}}` as
  `body.json`, then

  ```
  curl.exe -X POST https://<your-domain>/v1/events -H "Authorization: Bearer <ingest key>" -H "content-type: application/json" -d "@body.json"
  ```

  The answer is `{"event_id":"...","deliveries":2}`, and both deliveries appear as `delivered` on
  the Events screen within seconds.

## 6. Server-only pages (SSH tunnel)

The mock receiver's control page (switch a hook to `fail_500` for a demo) and Prometheus listen on
the server's 127.0.0.1 only. Open a tunnel, then use http://127.0.0.1:4000 and http://127.0.0.1:9090
in your browser:

```
ssh -i "C:\Users\<you>\.ssh\hookrelay" -L 4000:127.0.0.1:4000 -L 9090:127.0.0.1:9090 ubuntu@<public-ip>
```

## 7. Day to day

| Task                        | Command (in `~/hookrelay`)                                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Deploy new code             | `git pull && bash scripts/deploy/prod.sh up -d --build`                                                           |
| What runs                   | `bash scripts/deploy/prod.sh ps -a`                                                                               |
| Logs                        | `bash scripts/deploy/prod.sh logs -f --tail 100 worker` (or `api`, `caddy`, ...)                                  |
| Restart one service         | `bash scripts/deploy/prod.sh restart worker`                                                                      |
| Stop everything (data kept) | `bash scripts/deploy/prod.sh down`                                                                                |
| Back up the database        | `bash scripts/deploy/prod.sh exec -T postgres pg_dump -U hookrelay hookrelay \| gzip > backup-$(date +%F).sql.gz` |
| OS updates (monthly)        | `sudo apt-get update && sudo apt-get upgrade -y`, then `sudo reboot` if asked                                     |

After a reboot every service starts by itself (`restart: unless-stopped`). Logs are capped at 30 MB
per service. Kafka and Redis keep no data on purpose: PostgreSQL is the source of truth, and the
reconciler rebuilds lost messages and retry schedules from it.

### Stop it at night to save credits (AWS)

Stopped from 01:00 to 08:00 India time, the server costs about USD 2.03 a day instead of 2.84
(c7i-flex.large in Sydney): about 28% less. Two parts, in this order:

1. **On the server**, so the domain follows the new public IP after every start:
   `bash scripts/deploy/setup-duckdns.sh hookrelay-demo` (asks for the DuckDNS token).
2. **In AWS CloudShell** (Actions → Upload file → `scripts/deploy/aws-night-schedule.sh`):
   `bash aws-night-schedule.sh on`. It makes two EventBridge Scheduler schedules and a role that may
   only start and stop this instance. `status` shows them, `pause` keeps the server up (a late
   interview), `off` removes them; the file's header shows how to set other hours.

The live demo runs Monday to Saturday, 09:00 to midnight (about USD 11 a week):
`STOP_CRON='0 0 * * ? *' START_CRON='0 9 ? * MON-SAT *' bash aws-night-schedule.sh on`. CloudShell
refused to start there ("account verification is in progress"); the AWS CLI on a computer, after
`aws login`, runs the same script.

A server cannot start itself, which is why the schedule lives in AWS and not in the server's cron.

## 8. Troubleshooting

| Symptom                        | Likely cause                                                   | Fix                                        |
| ------------------------------ | -------------------------------------------------------------- | ------------------------------------------ |
| The site does not open at all  | security group (AWS) or security list (Oracle) without 80/443  | step 1.5 or 1b; rerun `setup-server.sh`    |
| `ssh` times out                | your IP changed; the SSH rule allows only "My IP"              | edit the rule for 22 → My IP               |
| The site broke after a restart | stopped and started: the public IP changed                     | `setup-duckdns.sh` (section 7)             |
| No padlock, certificate errors | the domain does not point to this IP yet, or port 80 is closed | `nslookup <domain>`; `prod.sh logs caddy`  |
| `api` never healthy            | migrations failed or Kafka still starting                      | `prod.sh logs migrate`, `prod.sh logs api` |
| Deliveries stay `pending`      | worker not running                                             | `prod.sh logs worker`                      |
| `.env.prod is missing`         | `init-env.sh` not run in this folder                           | step 3                                     |
| Out of disk                    | old images                                                     | `docker system prune` (keeps volumes)      |

## 9. Security notes

- Only 80 and 443 are public; every API call needs a key, and the server checks the role on each one.
- The AI agent is off (no `LLM_API_KEY`): a viewer key may start agent runs, so a key on a public
  demo would let visitors spend money. Turn it on only with a spend limit at the provider.
- The SSRF guard stays on; only the internal host `mock-receiver` may be reached over http and a
  private address (`SSRF_DEV_ALLOW_HOSTS`).
- Secrets live only in `.env.prod` on the server. Never commit it or paste it anywhere.
- Free-tier caveats: one server is a single point of failure, AWS's Free plan ends after 6 months or
  when the credits run out (Oracle may reclaim idle instances), and there is no automatic backup.
  Keep the demo video in the README as a link that always works.
