# Relay — Development Guide

## Prerequisites

- Node.js 22+ (see `.nvmrc`)
- pnpm 9+ (`corepack enable` will provision the pinned version automatically)
- Docker (for local PostgreSQL/Redis and container builds)

## Repository conventions

Applications live under `apps/` (`api`, `worker`, `web`).

Reusable domain/infrastructure packages live under `packages/` (`core`,
`db`, `redis`, `verify`, `cli`).

Documentation and architectural decisions live under `docs/`.

## Getting started

```bash
git clone <repo>
cd relay
pnpm install
cp .env.example .env
docker compose up -d
pnpm db:migrate   # applies the PostgreSQL schema migrations
pnpm dev          # runs apps/api and apps/worker in watch mode, and apps/web via Vite
```

`apps/api` serves `GET /healthz` and `GET /readyz` on `API_PORT` (default
`8080`). `apps/web` serves on `5173` via Vite.

## Local infrastructure

PostgreSQL and Redis run via Docker Compose (`docker-compose.yml`), with
persistent volumes and health checks. Development credentials in that file
are for local use only — they are not production credentials.

```bash
docker compose up -d     # start PostgreSQL + Redis
docker compose ps        # check health
docker compose down      # stop (add -v to also remove volumes)
```

## CLI quickstart (`relay listen`)

`packages/cli` provides a developer-facing CLI (ADR-013). Forward
webhooks for one source to a local server as you develop against them:

```bash
pnpm --filter @relay/cli build
node packages/cli/dist/index.js listen <source-id> \
  --forward-to http://localhost:3000/webhook \
  --api-key relay_xxx \
  --relay-url http://localhost:8080
```

(Once installed as a published package, this is simply `relay listen
...` — the `bin` entry is already configured in `packages/cli/
package.json`.)

`RELAY_API_KEY` and `RELAY_URL` environment variables are equivalent to
`--api-key`/`--relay-url` (flags win if both are set; `RELAY_URL`
defaults to `http://localhost:8080`). The source must already have at
least one destination configured — see ADR-013's "Known limitation" for
why. Docs/05-API.md "CLI" and README "Quickstart" have the full
contract (forwarding, reconnection, duplicate handling, failure
semantics).

## Dashboard

`apps/web` is the operator dashboard (ADR-014): a Vite + React +
TypeScript app that talks to `apps/api` purely through the existing
management REST API and WebSocket stream — it never bypasses or
re-implements delivery logic.

```bash
pnpm --filter @relay/web dev
```

This starts the Vite dev server (default `http://localhost:5173`). Sign
in with any active Relay management API key (`POST /api/v1/api-keys` via
the API, or an existing key) — the dashboard has no separate login
system.

**API/WebSocket connection**: in dev, Vite proxies `/api/*` (including
the WebSocket upgrade) to `VITE_API_URL` (default `http://localhost:8080`
— set it in `apps/web/.env.local` to point elsewhere), so the dashboard
is same-origin with the API and needs no CORS configuration on
`apps/api`. In production, deploy the built dashboard behind a reverse
proxy on the same origin as the API, the same way.

**Auth storage**: the API key lives only in that browser tab's
`sessionStorage` — cleared on tab close, never shared across tabs, never
sent anywhere but `Authorization: Bearer <key>` headers to Relay's own
API. See ADR-014 for the full trade-off discussion.

**Testing**: `pnpm --filter @relay/web test` runs component/unit tests
against a mocked `fetch` (no real `apps/api` server is started for these
tests — see ADR-014 "Consequences"). Validate against a real running
system manually before shipping dashboard changes: `pnpm dev` (root) to
start `apps/api`/`apps/worker`, then `pnpm --filter @relay/web dev`.

## Environment configuration

All environment variables live in `.env` (gitignored), based on
`.env.example`. `apps/api` and `apps/worker` validate their required
variables at startup with Zod and fail fast on missing/invalid config —
see `apps/api/src/env.ts` and `apps/worker/src/env.ts`.

## Common commands

Run from the repository root (Turborepo fans these out across the
workspace):

```bash
pnpm install        # install all workspace dependencies
pnpm build           # build all packages/apps
pnpm typecheck       # project-references typecheck, no emit
pnpm lint            # ESLint across the workspace
pnpm test            # Vitest across the workspace
pnpm format          # Prettier --write
pnpm format:check    # Prettier --check (used in CI)
```

## Database migrations

`packages/db` uses Drizzle ORM with `drizzle-kit` for migrations. The
schema (`packages/db/src/schema.ts`) implements the entities in
`docs/03-DATA-MODEL.md`: `projects`, `sources`, `destinations`, `events`,
`deliveries`, `attempts`.

```bash
pnpm db:generate     # generate a migration from packages/db/src/schema.ts
pnpm db:migrate      # apply pending migrations from packages/db/migrations
pnpm db:status       # list applied/pending migrations (read-only)
pnpm db:reset        # local dev only: drop + recreate schema, reapply migrations
```

`db:reset` refuses to run when `NODE_ENV=production` — it is a development
convenience, not a production repair tool (see `docs/11-OPERATIONS.md` "Data
safety").

Database integration tests (`packages/db/src/schema.integration.test.ts`)
run against a real PostgreSQL instance via `DATABASE_URL`, so
`docker compose up -d` (or an equivalent reachable PostgreSQL) must be
running before `pnpm test`.

## Code style

- TypeScript strict mode;
- explicit types at boundaries;
- Zod for external input validation;
- structured logging;
- no `any` unless justified;
- no hidden global state for correctness.

## Database changes

Every schema change requires:
1. migration;
2. updated schema definition;
3. affected query review;
4. relevant integration tests.

## API changes

Every contract change requires:
1. API documentation update;
2. validation/schema update;
3. integration test;
4. backward compatibility assessment.

## Architecture changes

Material changes require an ADR.

Examples:
- replacing Redis;
- changing delivery semantics;
- changing persistence ordering;
- changing retry model;
- changing authentication model.

## Pull request checklist

- [ ] Tests added/updated.
- [ ] Docs updated.
- [ ] Security implications reviewed.
- [ ] Migration included if schema changed.
- [ ] No secrets/logging regressions.
- [ ] Performance impact considered.
- [ ] Architecture invariants remain true.
