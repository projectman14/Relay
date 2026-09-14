# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- pnpm workspace + Turborepo monorepo foundation with `apps/{api,worker,web}`
  and `packages/{core,db,redis,verify,cli}`, matching the package boundaries
  in `CLAUDE.md`.
- Shared strict TypeScript configuration (`tsconfig.base.json`) with project
  references across all packages/apps.
- ESLint (flat config, typescript-eslint) and Prettier, wired to
  `pnpm lint` / `pnpm format` / `pnpm format:check` at the repo root.
- Vitest configured per package; `pnpm test` runs the full workspace.
- `apps/api`: Fastify bootstrap with Zod-validated environment config,
  structured Pino logging with secret redaction, `GET /healthz` and
  `GET /readyz` (the latter checking PostgreSQL and Redis connectivity),
  and graceful shutdown on `SIGTERM`/`SIGINT`.
- `apps/worker`: minimal start/stop lifecycle skeleton with the same
  environment validation, logging, and graceful shutdown handling as the
  API. Delivery processing is not implemented yet.
- `apps/web`: React + Vite placeholder app.
- `packages/db`: Drizzle ORM + `pg` connection/pool lifecycle, drizzle-kit
  migration tooling (`pnpm db:generate` / `pnpm db:migrate`), and an empty
  migrations directory. The Relay data model itself is not implemented yet.
- `packages/redis`: ioredis client with lazy connect, retry/backoff, and
  connect/disconnect/ping lifecycle helpers. Scheduling primitives and Lua
  scripts are not implemented yet.
- `packages/core`, `packages/verify`, `packages/cli`: package scaffolding
  with architecture-boundary documentation; domain logic is not implemented
  yet.
- `docker-compose.yml` for local PostgreSQL 16 and Redis 7 with persistent
  volumes and health checks, using clearly-documented dev-only credentials.
- Multi-stage, non-root `Dockerfile` with separate `api`, `worker`, and `web`
  build targets sharing one dependency/build stage.
- `.env.example` documenting all environment variables required by the
  current foundation (app env, log level, API port, PostgreSQL, Redis,
  encryption key for secrets at rest).
- GitHub Actions CI workflow running install, format check, lint, typecheck,
  test, and build on push/PR.

### Architecture

- Selected Drizzle ORM (not Prisma, per `CLAUDE.md`) with `drizzle-kit` as
  the migration/query-builder tooling for `packages/db`, since the
  architecture docs specify PostgreSQL schema/migrations ownership for that
  package without naming a specific tool.
