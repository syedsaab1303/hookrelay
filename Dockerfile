# HookRelay backend image. The api, the worker and the mock receiver share ONE image; the command
# picks the app (docker-compose.prod.yml). Build context is the repo root:
#   docker build -t hookrelay-app .
#
# Stages:
#   build     every dependency, compiles packages/core and the apps; also runs the migrations
#             (node-pg-migrate is a dev dependency)
#   prod-deps production dependencies of the apps only
#   runtime   (default) prod-deps + the compiled apps, as the unprivileged `node` user
#
# Runs on x86-64 and on ARM64 (Oracle Cloud Ampere): the only native dependency, the Kafka client,
# ships prebuilt binaries for Linux arm64 and x64, musl included.

FROM node:24.22.3-alpine AS base
RUN npm install -g pnpm@12.20.0
WORKDIR /repo
# Workspace manifests first, so the install layers are cached until a dependency changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/mock-receiver/package.json apps/mock-receiver/
COPY packages/core/package.json packages/core/
COPY e2e/package.json e2e/
COPY evals/package.json evals/
COPY loadtest/package.json loadtest/
COPY web/package.json web/

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/core/ packages/core/
COPY apps/ apps/
COPY scripts/ scripts/
COPY infra/migrations/ infra/migrations/
RUN pnpm --filter "./packages/*" --filter "./apps/*" build

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod --filter "./packages/*" --filter "./apps/*"

FROM node:24.22.3-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=prod-deps /repo/ ./
COPY --from=build /repo/packages/core/dist packages/core/dist
COPY --from=build /repo/apps/api/dist apps/api/dist
COPY --from=build /repo/apps/worker/dist apps/worker/dist
COPY --from=build /repo/apps/mock-receiver/dist apps/mock-receiver/dist
USER node
CMD ["node", "apps/api/dist/index.js"]
