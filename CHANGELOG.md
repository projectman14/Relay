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
- `packages/db`: Drizzle ORM + `pg` connection/pool lifecycle and drizzle-kit
  migration tooling (`pnpm db:generate` / `pnpm db:migrate`).
- `packages/redis`: ioredis client with lazy connect, retry/backoff, and
  connect/disconnect/ping lifecycle helpers. Scheduling primitives and Lua
  scripts are not implemented yet.
- `packages/verify`, `packages/cli`: package scaffolding with
  architecture-boundary documentation; domain logic is not implemented yet.
- `packages/core`: the delivery state machine — `claimDelivery`,
  `expireLease`, `recordAttemptResult`, `pauseForCircuitOpen`,
  `resumeFromPause` (docs/04-DELIVERY-ENGINE.md "State machine"), pure
  HTTP result classification (`classifyDeliveryResult`), a configurable
  retry policy with exponential backoff, jitter, and bounded `Retry-After`
  handling (`nextRetryAt`, `parseRetryAfter`), and a pure destination
  circuit-breaker state machine (`recordCircuitFailure`,
  `recordCircuitSuccess`, `evaluateCircuitCooldown`). All pure functions —
  no PostgreSQL/Redis/HTTP/worker dependencies; time and randomness are
  passed in explicitly for deterministic testing. 120 unit tests covering
  every documented state transition, invalid-transition rejection, HTTP
  status classification, retry/backoff/jitter/Retry-After edge cases, lease
  semantics (a worker crash is not a failed attempt), and the circuit
  breaker lifecycle.
- `docker-compose.yml` for local PostgreSQL 16 and Redis 7 with persistent
  volumes and health checks, using clearly-documented dev-only credentials.
- Multi-stage, non-root `Dockerfile` with separate `api`, `worker`, and `web`
  build targets sharing one dependency/build stage.
- `.env.example` documenting all environment variables required by the
  current foundation (app env, log level, API port, PostgreSQL, Redis,
  encryption key for secrets at rest).
- GitHub Actions CI workflow running install, format check, lint, typecheck,
  test, and build on push/PR.
- Initial PostgreSQL schema and migration for the Relay data model
  (`projects`, `sources`, `destinations`, `events`, `deliveries`,
  `attempts`), plus `pnpm db:status` (read-only migration status) and
  `pnpm db:reset` (local-dev-only schema reset, refuses to run when
  `NODE_ENV=production`).
- Real-PostgreSQL integration test suite for the schema (migrations apply
  to a clean database, foreign keys, the dedup unique constraint incl.
  nullable dedup keys, delivery state constraints, attempt/delivery
  referencing, replay lineage, documented indexes). CI now runs a
  PostgreSQL 16 service so these run on every push/PR.

### Architecture

- Selected Drizzle ORM (not Prisma, per `CLAUDE.md`) with `drizzle-kit` as
  the migration/query-builder tooling for `packages/db`, since the
  architecture docs specify PostgreSQL schema/migrations ownership for that
  package without naming a specific tool.
- Implemented the documented project/source/event/destination/delivery/attempt
  persistence model (docs/03-DATA-MODEL.md), enforcing only structural,
  database-owned invariants (NOT NULL, foreign keys, CHECK constraints on
  shape/ranges, uniqueness) — the delivery state machine itself stays in
  application/domain code, per docs/04-DELIVERY-ENGINE.md.
- Clarified in docs/03-DATA-MODEL.md that `destinations.source_id` is a
  nullable, optional routing/scoping field, not an ownership relationship —
  ownership follows `project_id`, matching the documented ERD, which shows
  no SOURCE-DESTINATION edge.
- Attempts are not yet partitioned: docs/03-DATA-MODEL.md notes attempts
  should be "designed for time partitioning," but no retention/interval
  policy is documented. Implementing native partitioning now would mean
  inventing that policy; the table is partition-ready (time-ordered,
  bounded row size via a `response_body` size CHECK) but unpartitioned
  until a retention policy is documented, ideally via an ADR.
- Centralized delivery transition and retry semantics in `packages/core`
  (no `delivery.status = ...`-style mutation elsewhere): every state
  change goes through a validated transition function that throws
  `InvalidDeliveryTransition` on an invalid precondition. Claiming a
  delivery and lease expiry never consume an attempt; only an actual
  recorded HTTP execution result (`recordAttemptResult`) does — this is
  what keeps a worker crash from being misrepresented as a failed
  delivery attempt (ADR-003 at-least-once).
- Implemented the destination circuit breaker's pure state transitions in
  `packages/core` (CLOSED/OPEN/HALF_OPEN), since docs/04-DELIVERY-ENGINE.md
  and ADR-005 describe the circuit breaker as one of a destination's
  isolation controls without specifying which package owns the state
  machine math. Failure/success *counting* and cross-worker coordination
  are explicitly left to the Redis/worker layer (not yet implemented) —
  these functions only decide transitions given counts/timestamps the
  caller supplies.
- A few retry/classification details are not explicit in
  docs/04-DELIVERY-ENGINE.md and were resolved as reasoned defaults rather
  than left ambiguous, documented in code comments: 1xx/3xx HTTP responses
  classify as terminal (non-retryable), following the same "not explicitly
  retryable → terminal" pattern the docs use for most 4xx; an explicit
  `Retry-After` value overrides the computed backoff (rather than
  combining the two) but is still clamped to `RetryPolicy.maxRetryAfterMs`;
  that same bound is reused as the default `Retry-After` ceiling; lease
  expiry reschedules immediately (`next_attempt_at = now`) since a crash
  warrants no backoff. None of these change a documented decision — they
  fill in cases the architecture doesn't cover.
