#!/usr/bin/env bash
# `docker compose` for the production stack, with its env file. Examples:
#   bash scripts/deploy/prod.sh up -d --build      start or update everything
#   bash scripts/deploy/prod.sh ps                 what runs, and its health
#   bash scripts/deploy/prod.sh logs -f worker     follow one service's logs
#   bash scripts/deploy/prod.sh run --rm api node apps/api/dist/cli/seed.js    demo tenant + keys
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ ! -f .env.prod ]]; then
  echo ".env.prod is missing: run bash scripts/deploy/init-env.sh <domain> first." >&2
  exit 1
fi
exec docker compose -f docker-compose.prod.yml --env-file .env.prod "$@"
