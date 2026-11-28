# HookRelay dashboard image: build the static bundle with Node, serve it with nginx.
# Build context is the repo root (the dashboard is part of the pnpm workspace):
#   docker build -f web/Dockerfile -t hookrelay-web .
# docker-compose.yml builds it as the `web` service.

FROM node:24.22.3-alpine AS build
RUN npm install -g pnpm@12.20.0
WORKDIR /repo

# Workspace manifests first, so the install layer is cached until a dependency changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/mock-receiver/package.json apps/mock-receiver/
COPY packages/core/package.json packages/core/
COPY e2e/package.json e2e/
COPY web/package.json web/
# Only the dashboard's own dependencies (no Kafka client, no Postgres driver).
RUN pnpm install --frozen-lockfile --filter @hookrelay/web

COPY web/ web/
RUN pnpm --filter @hookrelay/web build

FROM nginx:1.30.8-alpine
# The nginx image runs envsubst on /etc/nginx/templates/*.template at start (API_UPSTREAM below).
COPY web/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /repo/web/dist /usr/share/nginx/html
ENV API_UPSTREAM=http://host.docker.internal:3000
EXPOSE 80
