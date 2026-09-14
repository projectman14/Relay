# syntax=docker/dockerfile:1

# Relay container foundation.
#
# Produces separate, minimal runtime images for the API and worker
# processes from one multi-stage build. Both run as a non-root user.
# The web app is a static build served by its own lightweight stage.
#
# Build a specific target, e.g.:
#   docker build --target api -t relay-api .
#   docker build --target worker -t relay-worker .
#   docker build --target web -t relay-web .

ARG NODE_VERSION=22-alpine

# ---------------------------------------------------------------------------
# base: shared toolchain
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION} AS base
RUN corepack enable
WORKDIR /app

# ---------------------------------------------------------------------------
# deps: install full workspace dependencies (cached by lockfile)
# ---------------------------------------------------------------------------
FROM base AS deps
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/redis/package.json packages/redis/package.json
COPY packages/verify/package.json packages/verify/package.json
COPY packages/cli/package.json packages/cli/package.json
RUN pnpm install --frozen-lockfile

# ---------------------------------------------------------------------------
# build: compile all packages/apps
# ---------------------------------------------------------------------------
FROM deps AS build
COPY . .
RUN pnpm build

# ---------------------------------------------------------------------------
# api: production runtime
# ---------------------------------------------------------------------------
FROM base AS api
ENV NODE_ENV=production
RUN addgroup -S relay && adduser -S relay -G relay
COPY --from=build --chown=relay:relay /app/apps/api/dist ./apps/api/dist
COPY --from=build --chown=relay:relay /app/apps/api/package.json ./apps/api/package.json
COPY --from=build --chown=relay:relay /app/packages ./packages
COPY --from=build --chown=relay:relay /app/node_modules ./node_modules
COPY --from=build --chown=relay:relay /app/package.json ./package.json
COPY --from=build --chown=relay:relay /app/pnpm-workspace.yaml ./pnpm-workspace.yaml
USER relay
EXPOSE 8080
CMD ["node", "apps/api/dist/index.js"]

# ---------------------------------------------------------------------------
# worker: production runtime
# ---------------------------------------------------------------------------
FROM base AS worker
ENV NODE_ENV=production
RUN addgroup -S relay && adduser -S relay -G relay
COPY --from=build --chown=relay:relay /app/apps/worker/dist ./apps/worker/dist
COPY --from=build --chown=relay:relay /app/apps/worker/package.json ./apps/worker/package.json
COPY --from=build --chown=relay:relay /app/packages ./packages
COPY --from=build --chown=relay:relay /app/node_modules ./node_modules
COPY --from=build --chown=relay:relay /app/package.json ./package.json
COPY --from=build --chown=relay:relay /app/pnpm-workspace.yaml ./pnpm-workspace.yaml
USER relay
CMD ["node", "apps/worker/dist/index.js"]

# ---------------------------------------------------------------------------
# web: static build served by a minimal non-root nginx
# ---------------------------------------------------------------------------
FROM build AS web-build
RUN pnpm --filter @relay/web build

# Unprivileged variant listens on 8080 by default and runs as a non-root
# user out of the box, so no manual chown/user setup is required here.
FROM nginxinc/nginx-unprivileged:1.27-alpine AS web
COPY --from=web-build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
