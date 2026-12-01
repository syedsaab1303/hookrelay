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

**Tested so far (2026-12-01):** the whole stack on a laptop (x86-64, Docker Desktop) with
`SITE_ADDRESS=:80`: build, migrations, seed, an event delivered through Caddy with signatures
verified, a viewer key refused with 403, Prometheus scraping api and worker, only Caddy's ports
public, data kept across `down`/`up`. The image also builds for ARM64 and the Kafka client loads
there. Not yet tested: a real server, and HTTPS with a real domain.

## 1. The server: Oracle Cloud Always Free (about 1-2 hours, mostly waiting)

Any Ubuntu 24.04 machine with 2 CPUs and 4 GB RAM or more works; the stack needs about 2-3 GB.
Oracle's Always Free Ampere A1 allowance (2 OCPUs, 12 GB in 2026) costs nothing.

1. **Account:** oracle.com/cloud/free → Start for free. Pick the **home region** carefully, it cannot
   be changed (from India: India West (Mumbai) or India South (Hyderabad)). Card verification is a
   small temporary charge. Sign-ups are sometimes refused; then any other Ubuntu VM works the same.
2. **Recommended:** upgrade the account to Pay As You Go (Billing → Upgrade) so idle Always Free
   instances are not reclaimed, and add a budget alert (Billing → Budgets). Staying inside the Always
   Free limits still costs nothing.
3. **SSH key** (on your computer, cmd or PowerShell):
   `ssh-keygen -t ed25519 -f "C:\Users\<you>\.ssh\oracle_hookrelay"`
   The file without `.pub` is your private key: never share it.
4. **Instance:** Compute → Instances → Create instance. Image **Canonical Ubuntu 24.04**, shape
   **VM.Standard.A1.Flex** with **2 OCPUs and 12 GB** ("Always Free-eligible"), a new VCN with a
   **public subnet** and **a public IPv4 address**, and upload `oracle_hookrelay.pub`. "Out of
   capacity" happens often: try another availability domain or later. Note the public IP.
5. **Ports:** the instance's subnet → Security List → Add Ingress Rules: source `0.0.0.0/0`, TCP,
   port **80**; again for **443**. (Port 22 is open already.)
6. **Domain:** for a free one, duckdns.org → sign in → create a subdomain (for example
   `hookrelay-demo`) → put the server's public IP → update. Check with
   `nslookup hookrelay-demo.duckdns.org`. Any domain with an A record to the IP works.

## 2. Set up the server (10 minutes)

```
ssh -i "C:\Users\<you>\.ssh\oracle_hookrelay" ubuntu@<public-ip>
git clone https://github.com/syedsaab1303/hookrelay.git
cd hookrelay
bash scripts/deploy/setup-server.sh
exit
```

`setup-server.sh` opens ports 80 and 443 in the server's own firewall (Oracle's Ubuntu images reject
everything but SSH there, on top of the security list), installs Docker Engine and the Compose plugin
from Docker's repository, and lets your user run docker. Log in again so that applies.

## 3. Configure and start (10-15 minutes, mostly the first build)

```
ssh -i "C:\Users\<you>\.ssh\oracle_hookrelay" ubuntu@<public-ip>
cd hookrelay
bash scripts/deploy/init-env.sh hookrelay-demo.duckdns.org
bash scripts/deploy/prod.sh up -d --build
bash scripts/deploy/prod.sh ps
```

- `init-env.sh` writes `.env.prod` with fresh random secrets (readable by you only, ignored by git).
  **Copy it somewhere safe:** without its `SECRET_ENC_KEY` the stored signing secrets cannot be
  decrypted. It refuses to overwrite an existing file.
- The first build takes a few minutes on ARM. `ps` should show `migrate` and `kafka-init` exited (0)
  and the others running; `api` becomes `healthy`.
- Caddy asks Let's Encrypt for a certificate as soon as the domain points here and port 80 is open.

## 4. Demo data

```
bash scripts/deploy/prod.sh run --rm api node apps/api/dist/cli/seed.js
```

It creates a demo tenant, one API key per role and two endpoints (`alpha`, `beta`) on the internal
mock receiver, and prints the keys **once**. Keep the **admin** key private. The **viewer** key is
read-only and can go in the README so visitors can sign in to the dashboard.

## 5. Check it

- `https://<your-domain>` shows the dashboard with a padlock; sign in with the viewer key.
- Send an event with the admin key (from your computer):

  ```
  curl.exe -X POST https://<your-domain>/v1/events -H "Authorization: Bearer <admin key>" -H "content-type: application/json" -d "{\"type\":\"order.created\",\"payload\":{\"order_id\":\"ord_1\"}}"
  ```

  Both deliveries appear as `delivered` on the Events screen within seconds.

## 6. Server-only pages (SSH tunnel)

The mock receiver's control page (switch a hook to `fail_500` for a demo) and Prometheus listen on
the server's 127.0.0.1 only. Open a tunnel, then use http://127.0.0.1:4000 and http://127.0.0.1:9090
in your browser:

```
ssh -i "C:\Users\<you>\.ssh\oracle_hookrelay" -L 4000:127.0.0.1:4000 -L 9090:127.0.0.1:9090 ubuntu@<public-ip>
```

## 7. Day to day

| Task                        | Command (in `~/hookrelay`)                                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Deploy new code             | `git pull && bash scripts/deploy/prod.sh up -d --build`                                                           |
| What runs                   | `bash scripts/deploy/prod.sh ps`                                                                                  |
| Logs                        | `bash scripts/deploy/prod.sh logs -f --tail 100 worker` (or `api`, `caddy`, ...)                                  |
| Restart one service         | `bash scripts/deploy/prod.sh restart worker`                                                                      |
| Stop everything (data kept) | `bash scripts/deploy/prod.sh down`                                                                                |
| Back up the database        | `bash scripts/deploy/prod.sh exec -T postgres pg_dump -U hookrelay hookrelay \| gzip > backup-$(date +%F).sql.gz` |
| OS updates (monthly)        | `sudo apt-get update && sudo apt-get upgrade -y`, then `sudo reboot` if asked                                     |

After a reboot every service starts by itself (`restart: unless-stopped`). Logs are capped at 30 MB
per service. Kafka and Redis keep no data on purpose: PostgreSQL is the source of truth, and the
reconciler rebuilds lost messages and retry schedules from it.

## 8. Troubleshooting

| Symptom                        | Likely cause                                                   | Fix                                        |
| ------------------------------ | -------------------------------------------------------------- | ------------------------------------------ |
| The site does not open at all  | security list without 80/443, or the server firewall           | step 1.5; rerun `setup-server.sh`          |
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
- Free-tier caveats: one server is a single point of failure, the provider may reclaim it, and there
  is no automatic backup. Keep the demo video in the README as a link that always works.
