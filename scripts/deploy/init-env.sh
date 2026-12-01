#!/usr/bin/env bash
# Writes .env.prod for docker-compose.prod.yml, with fresh random secrets. Run once on the server:
#
#   bash scripts/deploy/init-env.sh hookrelay-demo.duckdns.org    a domain: HTTPS via Let's Encrypt
#   bash scripts/deploy/init-env.sh :80                           plain HTTP (local test only)
#
# It never overwrites an existing .env.prod: its SECRET_ENC_KEY decrypts the signing secrets stored
# in the database, and a new key would make every endpoint undeliverable. The file is readable by
# this user only and is ignored by git.
set -euo pipefail
cd "$(dirname "$0")/../.."

site="${1:-}"
if [[ -z "${site}" ]]; then
  echo "usage: bash scripts/deploy/init-env.sh <domain, or :80 for plain HTTP>" >&2
  exit 2
fi
if [[ -e .env.prod ]]; then
  echo ".env.prod already exists; not overwriting it (it holds the encryption key). Edit it by hand." >&2
  exit 1
fi
command -v openssl >/dev/null || { echo "openssl is needed (sudo apt-get install -y openssl)" >&2; exit 1; }

umask 077
cat > .env.prod <<EOF
# HookRelay production settings (docker-compose.prod.yml). Created $(date -u +%Y-%m-%dT%H:%M:%SZ).
# SECRET. Never commit, never paste in a chat. Back it up somewhere safe: without SECRET_ENC_KEY the
# signing secrets in the database cannot be decrypted.

# Public address: a domain (HTTPS) or :80 (plain HTTP, local tests).
SITE_ADDRESS=${site}

POSTGRES_PASSWORD=$(openssl rand -hex 24)
SECRET_ENC_KEY=$(openssl rand -base64 32)

LOG_LEVEL=info

# AI agent: off. A key here lets anyone with a viewer key spend it; see docs/DEPLOY.md first.
LLM_API_KEY=
LLM_MODEL=

# Retry profile. Production defaults; the demo profile makes dead letters appear within a minute:
# RETRY_BASE_MS=1000
# RETRY_CAP_MS=20000
# RETRY_MAX_ATTEMPTS=6
EOF

echo "Wrote .env.prod (only you can read it). Next: bash scripts/deploy/prod.sh up -d --build"
