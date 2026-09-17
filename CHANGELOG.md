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
- Durable webhook ingestion: `POST /in/:sourceId` (docs/05-API.md
  "Ingestion"). Captures the raw request body as `Buffer` via a
  route-scoped Fastify content-type parser (never parses-then-reconstructs
  JSON), verifies the signature when the source has one configured
  (`packages/verify`'s new generic HMAC-SHA256 scheme — see Security
  below), determines the `Idempotency-Key` header as the dedup key when
  present, and atomically persists the event plus one `pending` delivery
  per currently-configured active destination in a single PostgreSQL
  transaction (`@relay/db`'s new `ingestEvent`) before acknowledging.
  Deduplication is race-safe via `INSERT ... ON CONFLICT DO NOTHING`
  against the existing partial unique index, not an application-level
  check. Redis is never consulted on this path. Success responses are
  `201` (new event) or `200` (duplicate), matching docs/05-API.md's HTTP
  status guidance; rejections use `404` (unknown/expired source), `401`
  (invalid/missing signature), `413` (oversized payload, enforced by
  Fastify while reading — never buffered unbounded), or `500`
  (persistence failure or an unimplemented provider verifier), always in
  the documented `{"error": {code, message, requestId}}` envelope.
- Prometheus metrics at `GET /metrics`
  (`relay_ingest_requests_total`, `relay_ingest_errors_total`,
  `relay_ingest_duration_seconds`, `relay_ingest_payload_bytes` — exact
  names and label set from docs/08-OBSERVABILITY.md "Metrics" > "Ingest"),
  via `prom-client`.
- `@relay/db`: `findSourceById`/`isSourceExpired`,
  `listActiveDestinationsForSource`, and the transactional `ingestEvent`
  query, plus a `createIsolatedTestDb` test helper (exported via a
  `@relay/db/test-support` subpath) that gives each DB-integration test
  file its own throwaway database, so files migrating into `public`/
  `drizzle` schemas no longer race when Vitest runs them in parallel.
- `@relay/core`: `generateUlid` (pure, time- and RNG-injectable ULID
  generation for `events.id`) and `createPendingDelivery` (the canonical
  initial `DeliverySnapshot` for a freshly created delivery).
- 23 new real-PostgreSQL/real-Fastify integration tests for ingestion
  (happy path, multiple/zero destinations, dedup incl. a concurrent
  race-safety test, signature verification, raw-body byte-for-byte
  fidelity, oversized payload rejection, and a forced persistence
  failure proving no partial event/delivery graph and no false success)
  across `packages/db/src/queries/ingest.test.ts` and
  `apps/api/src/ingestion/ingest.integration.test.ts`.
- Redis-backed delivery scheduling and PostgreSQL reconciliation
  (docs/04-DELIVERY-ENGINE.md "Scheduler"/"Reconciliation", ADR-002).
  `@relay/redis` gained the `relay:scheduled` sorted-set API
  (`scheduleDelivery`/`scheduleDeliveries`, `unscheduleDelivery`,
  `claimReadyDeliveries` — an atomic Lua-based claim, see
  `packages/redis/src/lua-scripts.ts` — and non-destructive
  `peekReadyDeliveryIds`/`getReadyCount`/`getScheduledCount`/
  `getOldestScheduledAt`). `@relay/db` gained
  `findSchedulableDeliveries` (keyset-paginated over the existing
  `deliveries_pending_schedulable_idx`, ADR-008) and
  `findDeliveryStatuses`. `apps/worker` gained a `ReconciliationLoop`
  that runs on a fixed interval (never a tight scan loop), each run
  paging through due-and-pending PostgreSQL deliveries to sync them into
  Redis and removing Redis entries whose PostgreSQL delivery is no
  longer `pending`; backs off (capped exponential) after consecutive
  failures and never overlaps a still-running pass with a new one.
- `GET /metrics` on the worker process (`METRICS_PORT`, default 9091) —
  a minimal `node:http` server, not Fastify, since the worker has no
  other HTTP surface yet. Exposes `relay_scheduler_ready_deliveries` and
  `relay_scheduler_lag_seconds` (exact names from
  docs/08-OBSERVABILITY.md) plus `relay_reconciliation_*` counters/
  histograms (runs, duration, batch size, synced/stale-removed counts —
  see Architecture below for why these names aren't from docs/08
  verbatim).
- 41 new tests: 16 in `packages/redis` (ZSET scheduling, rescheduling,
  ready-window lookups, ordering, unscheduling, and — critically — a
  concurrent atomic-claim test proving 50 scheduled deliveries claimed
  by 10 concurrent callers never overlap); 9 in `packages/db`
  (`findSchedulableDeliveries` filtering/keyset pagination,
  `findDeliveryStatuses`); 12 in `apps/worker`'s `reconcile.test.ts`
  (sync pass, horizon filtering, stale-entry cleanup that never mutates
  PostgreSQL, idempotent duplicate runs, multi-batch pagination, and
  **the property test**: deleting all Redis scheduling data and
  confirming reconciliation restores every pending delivery without
  touching PostgreSQL) plus 5 in `reconciliation-loop.test.ts` (interval
  cadence, overlap prevention, stop() semantics, failure backoff,
  metrics).
- Authoritative PostgreSQL delivery claiming and worker lease lifecycle
  (docs/04-DELIVERY-ENGINE.md "Authoritative claim", "Lease lifecycle",
  "Crash recovery"). `@relay/db` gained three conditional-UPDATE queries
  — `claimPendingDelivery` (`PENDING` + due → `IN_FLIGHT` + lease, exactly
  the documented conditional UPDATE), `renewDeliveryLease` (extends an
  owned lease; a different worker can never renew another's lease), and
  `recoverExpiredLeases` (expired `IN_FLIGHT` → `PENDING`, lease cleared,
  `attempt_count` untouched — a crash is not an HTTP failure) — plus a
  new partial index (`deliveries_in_flight_lease_expiry_idx`, migration
  `0003`) so the reaper never scans every in-flight row.
- `apps/worker` gained the actual worker loop: `ClaimLoop` (Redis
  candidate → PostgreSQL authoritative claim → hands successfully-claimed
  deliveries to a pluggable execution placeholder — no outbound HTTP
  yet), `LeaseRenewalLoop` (one per actively-claimed delivery, renews
  independently of the main loop's cadence, stops immediately and
  non-recoverably on a definitive renewal failure, retries transient
  errors without surrendering ownership), and `LeaseReaperLoop`
  (interval-based, bounded-batch expired-lease recovery, safe to run
  from multiple worker processes concurrently via `FOR UPDATE SKIP
  LOCKED`). Replaces the previous placeholder `Worker` class, which is
  now superseded by real claim processing.
- A stable-per-process, random worker identity (`generateWorkerId`) —
  distinct across concurrently running worker processes, with no
  host/system information embedded.
- Prometheus metrics for the claim/lease layer: `relay_scheduler_claims_total`,
  `relay_lease_expirations_total`, and `relay_lease_recoveries_total` are
  now actually wired up (docs/08-OBSERVABILITY.md names, deliberately
  left unregistered in the prior PR since nothing called the underlying
  operations yet), plus `relay_worker_pg_claims_total{result}`,
  `relay_worker_lease_renewals_total{result}`, `relay_worker_active_leases`,
  and `relay_worker_loop_duration_seconds{loop}` extending the
  established convention for what docs/08 doesn't name explicitly.
- 82 new tests, nearly all against real PostgreSQL and/or real Redis: 21
  in `packages/db/src/queries/leases.test.ts` (claim/not-due/wrong-state/
  nonexistent, two concurrency tests — one delivery raced by 10 workers,
  50 deliveries raced by 5 workers — renewal ownership, lease recovery
  incl. a dedicated renewal-vs-recovery race test and concurrent-reaper
  no-double-recovery test, and a full crash-recovery lifecycle test); 6
  in `apps/worker/src/claim/claim-flow.integration.test.ts` (the real
  Redis-candidate-to-PostgreSQL-claim flow together, stale candidates for
  every non-claimable status, and the 50-delivery/5-worker concurrency
  scenario run through the actual coordination path); 18 loop-level
  control-flow tests (`lease-renewal-loop`, `claim-loop`,
  `lease-reaper-loop`) using injected fakes and fake timers rather than
  real I/O, following the pattern established for `reconciliation-loop.test.ts`.
- Outbound HTTP delivery execution (docs/04-DELIVERY-ENGINE.md "Attempt
  lifecycle", "Result classification", "Backoff", "Important crash
  window"), replacing the no-op execution placeholder from PR #6 with a
  real implementation: `apps/worker/src/execution/delivery-executor.ts`
  orchestrates load-context → construct request → send with bounded
  timeouts → classify (`@relay/core`, never duplicated) → atomically
  commit attempt + delivery outcome, conditioned on continued lease
  ownership → best-effort mirror a scheduled retry into Redis.
  `apps/worker/src/execution/http-client.ts` is the pure HTTP transport
  (Node's built-in `fetch`, no new dependency — see below);
  `apps/worker/src/execution/header-filter.ts` builds the outbound
  request headers.
- `packages/db/src/queries/execution.ts`: `loadDeliveryExecutionContext`
  (joins a claimed delivery to its event and destination) and
  `recordAttemptOutcome` — the atomic commit at the center of this PR. It
  inserts the `attempts` row unconditionally (the real HTTP outcome,
  independent of lease ownership) and updates the delivery only if
  `status = 'in_flight' AND lease_owner = :workerId` still holds at
  commit time — PostgreSQL's conditional UPDATE, not an in-memory flag,
  is what decides whether this worker's outcome is applied. See its doc
  comment for the crash-window race this protects against and how the
  new `attempts_delivery_attempt_number_unique` constraint (already
  present in the schema) backstops it: two workers computing the same
  "next" attempt number after a lease was lost and recovered mid-flight
  can never both commit — the loser's whole transaction rolls back on a
  unique-violation, which callers treat as a lost race, not a crash.
- HTTP timeouts, redirects, and response capture, per docs/06-SECURITY.md
  "Outbound request safety": two layered timeouts sharing one
  `AbortController` (`HTTP_RESPONSE_TIMEOUT_MS`, bounding time to first
  byte, and `HTTP_TOTAL_TIMEOUT_MS`, bounding the entire execution
  including reading the body — Node's `fetch` has no lower-level raw
  socket connect callback, so this is the closest honest two-phase split
  achievable without adding an HTTP client dependency); `redirect:
  'manual'` so Relay never follows a redirect (docs/06-SECURITY.md
  "Redirects: disable by default initially") — a 3xx is classified
  as-received (terminal, per `@relay/core`'s existing classification
  rules, unchanged by this PR); response bodies bounded by
  `HTTP_MAX_RESPONSE_BODY_BYTES` (default 64 KiB, matching the existing
  `attempts.response_body` CHECK constraint), streamed and cancelled as
  soon as the bound is hit rather than read-then-discarded, with
  `response_body_truncated` set when applicable (the column already
  existed, unused until now); `set-cookie` is never captured from
  destination responses.
- Outbound request construction strips hop-by-hop headers (RFC 7230
  §6.1), `host`/`content-length` (recomputed), `authorization`/`cookie`
  (inbound-only credentials), `x-relay-signature` (Relay's own inbound
  verification header), and `x-forwarded-*`/`forwarded` (internal
  routing metadata) from the original event's stored headers before
  forwarding the rest; adds `x-relay-delivery-id`, `x-relay-event-id`,
  and `x-relay-attempt` so a destination can correlate a delivery.
  Outbound payload signing (docs/06-SECURITY.md "Outbound signing") is
  explicitly deferred — that section already documents the header
  name/algorithm as "an open implementation decision, not yet specified,"
  and inventing one was out of scope for this PR.
- Wired up the remaining docs/08-OBSERVABILITY.md "Delivery" metrics —
  `relay_deliveries_total`, `relay_delivery_duration_seconds`,
  `relay_delivery_attempts_total`, `relay_delivery_retries_total`,
  `relay_delivery_failures_total` — plus two documented non-silent
  extensions, `relay_delivery_timeouts_total{phase}` and
  `relay_delivery_lease_lost_total`, following the `relay_worker_*`
  convention established in PR #6. Bounded labels only — outcome/phase
  enums, never delivery/event/worker IDs or destination URLs.
- 117 new tests: 9 unit (`header-filter.test.ts`, outbound header
  filtering); 10 unit against real local HTTP servers, no PostgreSQL/Redis
  (`http-client.test.ts` — bounded body truncation without ever buffering
  more than the configured maximum, redirect-not-followed, response- and
  total-phase timeouts, hanging-endpoint bound, connection-refused
  classification); 13 fully-injected unit (`delivery-executor.test.ts` —
  classification wiring for every outcome including Retry-After
  precedence and retry exhaustion, lease-lost handling, unique-violation
  handled as a lost race not a crash, Redis-scheduling-failure
  resilience); 8 real-PostgreSQL (`packages/db/src/queries/execution.test.ts`
  — atomic commit on success/retry, delivery left untouched when the
  lease is no longer owned including after reaper recovery, the stale
  attempt-number race rejected by the unique constraint with the winner's
  state intact, deterministic attempt numbering); 16 real
  PostgreSQL+Redis+fake-HTTP-destination end-to-end
  (`delivery-flow.integration.test.ts` — covers every scenario the task
  specified: 2xx/4xx/5xx/429-with-Retry-After/timeout/network-failure/
  retry-exhaustion outcomes, attempt row + attempt_count correctness,
  lease cleared in every outcome, a Redis scheduling failure left
  DB-recoverable and then repaired by reconciliation, the full
  at-least-once crash-then-reattempt lifecycle with the destination
  actually hit twice, the lease-lost-mid-execution race proving a stale
  worker cannot overwrite a newly-claimed delivery's outcome, bounded
  response body, a hanging endpoint not blocking the worker, redirects
  not followed, and inbound headers not blindly forwarded).
- Per-destination isolation and backpressure (ADR-005, ADR-009): distributed
  concurrency limits, rate limiting, and circuit-breaker coordination, so
  one slow or failing destination can never starve another. Admission is
  checked in order — circuit → rate limit → concurrency — always before
  a concurrency slot is occupied and always before any HTTP request.
  `packages/redis` gained three focused primitives, each a small atomic
  Lua script: `acquireDestinationSlot`/`releaseDestinationSlot` (a
  per-destination sorted set of expiring acquisition tokens — a crashed
  worker's slot is pruned lazily on the next acquisition attempt, no
  reaper needed); `admitDestinationRateLimit` (a token bucket — exact
  burst then sustained `rate_limit_rps`, `rate_limit_rps = NULL` disables
  it entirely); and `admitDestinationCircuit`/`recordDestinationCircuitOutcome`/
  `abortDestinationCircuitProbe` (the OPEN → HALF_OPEN transition and
  single-probe-holder guarantee as one atomic operation, so concurrent
  workers can never both believe they hold the probe, and the probe lock
  itself expires so a crashed prober never leaves the circuit stuck in
  HALF_OPEN).
- `apps/worker/src/execution/destination-admission.ts` orchestrates the
  three controls for `delivery-executor.ts`: a rejection is never
  treated as an HTTP attempt (no attempt row, no `attempt_count`
  increment, no circuit signal) and never holds the delivery's
  PostgreSQL lease — it's released immediately via a new
  `releaseDeliveryLease` (`packages/db`, the same ownership-aware
  conditional UPDATE as every other lease operation) and rescheduled:
  precisely, using the rate limiter's computed wait or the circuit's
  cooldown remaining; a short bounded delay for "concurrency full",
  which has no equivalently precise signal. If Redis is unavailable, the
  check fails closed — rejected and rescheduled, never executed unmetered.
- Circuit-breaker failure/success signals reuse `@relay/core`'s existing
  result classification without duplicating it: a retryable-failure
  outcome (408/425/429/5xx/network/timeout) counts as a circuit failure,
  success counts as a circuit success, and an ordinary application-level
  4xx is circuit-neutral (the destination is reachable and responding,
  just rejecting the payload — docs/04-DELIVERY-ENGINE.md "Circuit
  breaker").
- `destinations.circuit_state`/`circuit_opened_at` (existing, previously
  unused columns) are now best-effort mirrored on every real transition,
  for external inspection continuity — never read back to make an
  admission decision.
- Wired up the remaining docs/08-OBSERVABILITY.md "Destination controls"
  metrics: `relay_destination_concurrency_acquire_total`,
  `relay_destination_concurrency_rejected_total`,
  `relay_destination_rate_limit_rejected_total`,
  `relay_destination_circuit_open_total`,
  `relay_destination_circuit_half_open_total`,
  `relay_destination_circuit_transitions_total`,
  `relay_destination_admission_latency_seconds`, plus one documented
  non-silent extension (`relay_destination_concurrency_active`, a
  per-process gauge). No destination ID or URL in any label.
- 87 new tests, nearly all against real Redis and/or real PostgreSQL: 26
  in `packages/redis` (`destination-concurrency.test.ts`,
  `destination-rate-limiter.test.ts`, `destination-circuit.test.ts` — real
  concurrency races proving the limit is never exceeded, crash recovery
  for both the concurrency slot and the half-open probe lock, burst/refill
  behavior, the full CLOSED→OPEN→HALF_OPEN→CLOSED/OPEN lifecycle, only one
  probe ever granted under a real 20-way race); 3 in `packages/db`
  (`releaseDeliveryLease` ownership-aware release,
  `updateDestinationCircuitState` mirror); 22 fully-injected unit in
  `apps/worker` (`delivery-executor.test.ts` — admission rejection paths,
  fail-closed on a thrown admission check, circuit-outcome mapping); 15
  real PostgreSQL+Redis+fake-HTTP-destination end-to-end
  (`destination-isolation.integration.test.ts` — a real blocking HTTP
  server proving at most N simultaneous requests for `max_concurrency = N`
  under real concurrent execution (never mocked counters), destination A
  hanging without affecting destination B's latency, a crashed worker's
  concurrency slot and half-open probe both recovering automatically,
  burst-then-reject rate-limit behavior across simulated workers, the
  full open→half-open→closed/reopened circuit lifecycle via real HTTP
  responses, real Redis unavailability failing closed without corrupting
  delivery state, and confirmation that a full destination never
  hot-loops or holds its lease indefinitely).
- Operator recovery for failed/dead deliveries (ADR-007, ADR-009,
  ADR-010): delivery inspection, DLQ visibility, and replay. New
  management endpoints — `GET /api/v1/deliveries/:id`,
  `GET /api/v1/deliveries/:id/attempts` (keyset-paginated on the existing
  `attempts_delivery_attempt_number_unique` index), `GET
  /api/v1/deliveries/:id/payload` (exact raw bytes), `GET /api/v1/dlq`
  (a logical view over `deliveries.status = 'dead'`, not a second
  physical queue — keyset-paginated on the new
  `deliveries_dead_created_at_idx`, filterable by `destinationId`/
  `sourceId`/`createdAfter`/`createdBefore`), and `POST
  /api/v1/deliveries/:id/replay`.
- Replay (`packages/db/src/queries/replay.ts`) creates a brand-new
  `pending` delivery referencing the same event and destination —
  `replayed_from` lineage, `attempt_count = 0` — and never rewrites the
  original (ADR-007: the original's status and attempt history stay
  exactly as they were). Eligible only from `failed`/`dead` (`409`
  otherwise); a replayed delivery goes through the *exact same* pipeline
  as any other delivery — Redis scheduling, PostgreSQL claim/lease,
  destination circuit/rate-limit/concurrency admission, the HTTP
  executor — nothing special-cases "this came from a replay."
  Replay-of-a-replay lineage points to the root original, never chains
  (`D3.replayedFrom = D1`, not `D2`) — see docs/04-DELIVERY-ENGINE.md
  "Replay".
- Durable, cross-instance replay idempotency (`Idempotency-Key`, required
  — docs/05-API.md): a new `replay_requests` table
  (`(original_delivery_id, idempotency_key)` primary key) makes the same
  key+delivery always resolve to the same replay, atomically — the new
  delivery and the idempotency record are inserted in one transaction; a
  conflict rolls back the entire transaction (no orphaned delivery row)
  and a follow-up read returns the winning replay instead. Proven under a
  real 10-way concurrent race in
  `packages/db/src/queries/replay.test.ts`. Deliberately not an in-memory
  map — this must (and does) work across multiple API instances and
  survive a process restart.
- Minimal management API-key authentication (ADR-010): a new `api_keys`
  table stores `sha256(rawKey)`, never the raw key; every new endpoint
  authenticates via `Authorization: Bearer <key>` and derives the
  authenticated project server-side, never from a request path/body
  parameter. Every query is project-scoped at the query level (joined
  through `events.project_id`), making "belongs to another project" and
  "doesn't exist" the same `404` — no cross-project existence leak. Key
  issuance/rotation/revocation endpoints are not yet implemented — see
  ADR-010's "Deferred" reasoning.
- Sensitive-value redaction for inspection responses
  (`apps/api/src/redact.ts`): `authorization`, `cookie`, `set-cookie`,
  `proxy-authorization`, and `x-api-key` are redacted from both inbound
  event headers and outbound attempt response headers before they ever
  leave the API. `destinations.signing_secret_ciphertext` is never
  included in any response.
- Wires up two documented non-silent metric extensions:
  `relay_dlq_entries_total`, `relay_delivery_replays_total{outcome}`,
  `relay_delivery_replay_failures_total{reason}` — bounded labels only,
  never a delivery/event ID.
- 90 new tests, nearly all against real PostgreSQL (and real Redis where
  a replay's Redis scheduling is exercised): 16 in
  `packages/db/src/queries/replay.test.ts` (eligibility per status,
  cross-project isolation, new-delivery field correctness, event
  non-duplication, original-delivery immutability, replay-of-replay root
  lineage, and the idempotency suite including a real 10-way concurrent
  race); 13 in `packages/db/src/queries/inspection.test.ts`
  (project-scoped fetch/404, attempt keyset pagination, payload
  project-scoping, DLQ listing/pagination/filtering/bounding); 19 in
  `apps/api/src/deliveries/route.integration.test.ts` and 7 in
  `apps/api/src/dlq/route.integration.test.ts` (real Fastify app via
  `.inject()`: auth required, cross-project 404s, header redaction,
  attempt pagination end-to-end, exact raw payload bytes, replay
  end-to-end including the real Redis scheduler, `Idempotency-Key`
  required, idempotent-repeat `200` vs first-call `201`, `409` for every
  non-eligible status, and Redis-scheduling-failure recovery proven
  against a real unreachable Redis).
- Production-grade API-key lifecycle (ADR-011): `POST /api/v1/api-keys`
  (create, returns the plaintext key exactly once), `GET
  /api/v1/api-keys` (paginated metadata, never a hash or plaintext key),
  `POST /api/v1/api-keys/:id/revoke` (idempotent, no physical delete,
  self-revocation allowed), and `POST /api/v1/api-keys/:id/rotate`
  (grace-period rotation — the old key stays active until separately
  revoked). New `api_keys.expires_at` and `api_keys.rotated_to` columns
  (migration `0004`), a new `api_keys_project_created_at_idx` index.
  Structured audit logging (action/outcome/subject/actor, never a
  secret) and new metrics: `relay_api_key_created_total`,
  `relay_api_key_revoked_total`, `relay_api_key_rotated_total`.
- Redis-coordinated authentication rate limiting (ADR-011), reusing PR
  #8's token-bucket Lua script under a new key namespace: two
  independent dimensions (source IP, and the credential's non-secret
  prefix when parseable) so a single noisy source never blocks unrelated
  valid traffic. Fails open on Redis unavailability, deliberately unlike
  destination admission's fail-closed policy (ADR-009) — see ADR-011.
  New `TRUST_PROXY`, `AUTH_RATE_LIMIT_PER_SECOND`,
  `AUTH_RATE_LIMIT_BURST_MULTIPLIER`, `AUTH_RATE_LIMIT_BUCKET_TTL_SECONDS`
  env vars; new `relay_authentication_rate_limited_total` and
  `relay_authentication_failures_total{reason}` metrics.
- 61 new tests: 18 in `packages/db/src/queries/auth.test.ts` (creation,
  hash-lookup exclusion of revoked/expired, expiry boundary semantics,
  listing/pagination, concurrent-revoke race safety), 5 in
  `packages/redis/src/auth-rate-limiter.test.ts` (admission, per-bucket
  isolation, burst/refill), 8 in `apps/api/src/key-format.test.ts`
  (including a real bug caught in this PR: base64url's alphabet
  legally includes `_`, so a naive `split('_')` intermittently failed to
  extract the rate-limit prefix dimension — fixed with fixed-offset
  slicing instead), and 25 in
  `apps/api/src/api-keys/route.integration.test.ts` (real Fastify app +
  real PostgreSQL + real Redis: create/list/revoke/rotate, cross-project
  404s, self-revocation, idempotent revocation, uniform 401 across
  unknown/revoked/expired, 429 with `Retry-After`, per-identifier
  rate-limit isolation, and regression coverage proving a revoked key
  loses access to delivery inspection/DLQ/api-key routes alike).
- WebSocket live delivery events (ADR-012): `GET /api/v1/events/stream`,
  authenticated/project-scoped exactly like every REST management
  endpoint. Six versioned event types
  (`delivery.pending`/`in_flight`/`succeeded`/`failed`/`dead`/`replayed`)
  published best-effort, strictly after the corresponding PostgreSQL
  commit, via a single global Redis pub/sub channel
  (`relay:events`) fanned out per-instance to that instance's own
  project-scoped connections. Connection management: heartbeat
  (ping/pong, terminates a non-responsive connection within ~2x the
  configured interval), backpressure (a connection whose
  `bufferedAmount` exceeds a configured threshold is dropped, never
  blocking other connections), and total/per-project connection limits.
  Browser-compatible authentication fallback (first-message auth) for
  clients that cannot set an `Authorization` header — deliberately never
  a query-parameter credential. New `packages/core/src/events/
  delivery-events.ts` (pure event contract + validator),
  `packages/redis/src/event-publisher.ts` /
  `event-subscriber.ts` (dedicated pub/sub connection required — never
  the same client as ordinary Redis commands), and
  `apps/api/src/ws/*` (connection registry, broadcaster, route,
  first-message auth). New `WS_HEARTBEAT_INTERVAL_MS`,
  `WS_AUTH_TIMEOUT_MS`, `WS_MAX_CONNECTIONS_PER_PROJECT`,
  `WS_MAX_TOTAL_CONNECTIONS`, `WS_MAX_BUFFERED_BYTES`,
  `WS_MAX_MESSAGE_BYTES` env vars and `relay_websocket_*` metrics
  (connections/rejections/published/dropped/disconnects/broadcast
  duration). No schema changes — the stream is intentionally ephemeral,
  never a durable event log.
- 55 new tests: 17 in `packages/core/src/events/delivery-events.test.ts`
  (pure builder/validator, including malformed-input rejection), 5 in
  `packages/redis/src/event-publisher.test.ts` (real Redis,
  cross-connection and multi-subscriber delivery, unrelated-channel
  isolation, malformed-message handling), 14 in
  `apps/api/src/ws/connection-registry.test.ts` (fake-timer-driven
  heartbeat timeout, backpressure disconnects, connection limits), 16 in
  `apps/api/src/ws/route.integration.test.ts` (real `ws` client against
  a real listening Fastify app: both auth paths,
  missing/invalid/revoked/expired credentials, rate limiting, project
  isolation including a client-supplied `projectId` having no effect,
  connection limits, oversized-frame rejection, exact event delivery, no
  durable replay after reconnect, and two API instances propagating one
  project's event to their own clients purely through Redis while
  staying isolated from another project), and 8 in
  `apps/worker/src/execution/delivery-events.integration.test.ts` (real
  Redis subscriber proving every worker-side publication point, plus
  that an unreachable Redis and a hanging publish never affect the
  delivery outcome or block `execute()` from returning).
- `relay listen <source-id>` developer CLI (ADR-013,
  `packages/cli`): forwards a Relay source's webhooks to a local HTTP
  server via `--forward-to`, by consuming the existing authenticated
  WebSocket event stream (ADR-012) and REST inspection API — never a
  second delivery backend. `--api-key`/`--relay-url` flags with
  `RELAY_API_KEY`/`RELAY_URL` environment equivalents (flags win;
  `RELAY_URL` defaults to `http://localhost:8080`). Forwards the exact
  original method/Content-Type/raw body (never re-parsed) plus safe
  headers and `X-Relay-Event-Id`/`X-Relay-Delivery-Id`/
  `X-Relay-Source-Id`; strips credential-bearing and hop-by-hop headers;
  never follows a redirect from the local server. A local forwarding
  failure is logged and never reported back to Relay or reflected in
  Relay's own retry behavior. Best-effort, bounded, in-memory
  duplicate suppression keyed by webhook event ID (`packages/cli/src/
  dedup.ts`) — explicitly not exactly-once. Exponential-backoff
  reconnection with jitter, reset only after a connection holds open
  past a stability window (catches a flapping-server reconnect-storm
  bug found during this PR's own test-writing — see Architecture
  below). Clean shutdown on SIGINT/SIGTERM: closes the socket, aborts
  in-flight forwards, clears every timer.
- Operator dashboard (ADR-014, `apps/web`): Overview, Deliveries (server-
  paginated, status-filterable), Delivery detail (delivery/event/
  destination info, replay lineage, attempt history, raw payload viewer
  with formatted/raw JSON toggle), Dead Letter Queue (paginated,
  destination/source/date filters), and API Keys (create/list/revoke/
  rotate, one-time plaintext reveal on creation/rotation) pages.
  Authenticates with the existing management API key
  (`Authorization: Bearer`) — no new auth system. Live updates via the
  existing `GET /api/v1/events/stream` WebSocket (ADR-012), used only to
  invalidate React Query cache entries and trigger a REST refetch —
  never treated as authoritative delivery state. A small connection
  indicator (Live/Reconnecting/Offline) mirrors `packages/cli`'s
  full-jitter backoff-with-stability-window reconnection design
  (ADR-013). Replay button understands backend-authoritative eligibility
  (`failed`/`dead` only), generates a fresh `Idempotency-Key` per
  intentional click, and preserves that key across a retry after a
  network-ambiguous failure. 61 tests across authentication, list/detail/
  pagination, replay (eligibility, idempotency, error handling), DLQ,
  API-key lifecycle, WebSocket (connect/reconnect/backoff/invalidation/
  no duplicate connections), and security (payload/response content with
  embedded HTML/script rendered as inert text, never live markup).
- `GET /api/v1/deliveries` (ADR-014): keyset-paginated list of
  deliveries across every status for the authenticated project (the API
  previously only supported single-delivery lookup and the DLQ's
  dead-only list), built as a thin generalization of the existing DLQ
  query (`listDeliveriesForProject`, with `listDlqEntries` now a
  one-line wrapper around it) rather than a parallel implementation.
  Same opaque-cursor `(createdAt, id)` DESC convention as every other
  list endpoint (ADR-008); `?limit` (max 100), `?status`,
  `?destinationId`, `?sourceId`, `?createdAfter`/`?createdBefore`.
- `DeliveryEventData.sourceId` (ADR-013): the WebSocket event envelope
  now carries the inbound source ID, populated at every existing
  publish point from data already one join away (no new queries, no
  schema change) — enables `relay listen`'s source-scoped filtering of
  the otherwise project-scoped stream.
- 39 new tests in `packages/cli` (`url-validation`, `dedup`, `config`,
  `forwarder` — real local HTTP server, `rest-client` — real local HTTP
  server, `ws-client` — real local WebSocket server covering
  reconnect/backoff/stability-reset/no-duplicate-connections/shutdown,
  `commands/listen` — filtering/dedup/forwarding orchestration,
  `program` — Commander command-parsing, `shutdown` — signal wiring),
  plus updated tests across `packages/core`, `packages/redis`,
  `packages/db`, `apps/api`, and `apps/worker` for the new `sourceId`
  field.
- Source & destination management API (ADR-015):
  `POST/GET/PATCH/DELETE /api/v1/sources` and `/api/v1/destinations`,
  completing a gap documented in `docs/05-API.md` since the original API
  contract but never implemented — previously the only way to get a
  source or destination into the system was a direct database insert.
  Every route is authenticated and project-scoped under the same "not
  found OR not yours" uniform-404 rule as every other management
  endpoint; `GET` list routes are keyset-paginated (ADR-008), `?limit`
  capped at 100. Destination `url` is validated as a well-formed
  `http(s)://` URL with no embedded credentials or fragment (no SSRF
  blocking — see Security below and ADR-015). An optional destination
  `sourceId` is verified to belong to the same project before being
  accepted, on both create and update, inside the same transaction as
  the write. `packages/db` gained `createSource`/`listSourcesForProject`/
  `findSourceForProject`/`updateSource`/`expireSource` and
  `createDestination`/`listDestinationsForProject`/
  `findDestinationForProject`/`updateDestination`/`disableDestination`.
  No new database migration and no new environment variable — both
  tables already had the columns needed. 113 new tests across
  `packages/db/src/queries/sources.test.ts` (new file),
  `packages/db/src/queries/destinations.test.ts` (extended), and two new
  `apps/api` integration test files, covering create/list/get/update/
  soft-delete, project isolation, keyset pagination with no overlap
  between pages, cross-project `sourceId` rejection, existing database
  CHECK constraints, and — the key regression case — that soft-deleting
  a source/destination that already has real event/delivery/attempt
  history succeeds with no foreign-key violation and leaves that history
  completely untouched.
- Event inspection API: `GET /api/v1/events`, `GET /api/v1/events/:id`,
  `GET /api/v1/events/:id/payload` — read-only, closing a real
  inspectability gap: an event ingested for a source with no
  currently-configured destinations gets zero delivery rows, and until
  now such an event's payload was unreachable through any API endpoint
  (`GET /api/v1/deliveries/:id/payload` is keyed by a delivery ID that
  doesn't exist for it). The new payload endpoint queries `events`
  directly, so every ingested event — regardless of delivery count — is
  now fully inspectable: listed, fetched, and its exact raw payload
  retrieved byte-for-byte, never re-serialized. List supports
  `sourceId`/`dedupKey`/`receivedAfter`/`receivedBefore` filters plus
  `destinationId`/`deliveryStatus`, which are explicitly delivery-based
  ("this event has at least one delivery matching X," using `EXISTS`
  semi-joins so events stay unique and pagination stays correct — never
  a join that would duplicate or widen the outer result), documented as
  such since an event has no single status of its own. Event detail
  includes a bounded summary of every delivery the event fanned out to
  (never the full attempt history or payload). `packages/db` gained
  `listEventsForProject`/`findEventForProject`/`getEventPayload`. No new
  database migration — the existing `events_project_received_at_idx`
  already supports the primary project/time keyset-pagination path.
  Event-level replay (`POST /api/v1/events/:id/replay`) remains
  explicitly out of scope, unchanged from its prior "not yet
  implemented" status — a distinct, broader operation deserving its own
  design decision, not bundled into a read-only PR. 53 new tests across
  `packages/db/src/queries/events.test.ts` (new file, including the
  exact destination+status combined-matching matrix this filter design
  requires) and a new `apps/api` integration test file, covering list/
  get/payload, project isolation, keyset pagination, every filter
  (individually and combined), sensitive-header redaction, secret
  absence, and the zero-delivery-event case end-to-end through the real
  ingestion transaction.
- Fresh-installation bootstrap (`pnpm bootstrap`, `apps/api/src/
  bootstrap.ts`): closes a real gap where a new installation had no
  product-facing way to obtain its first management API key — there is
  no `/api/v1/projects` endpoint, and `POST /api/v1/api-keys` itself
  requires an authenticated key. The command creates exactly one
  project and one API key, reusing the same key generation
  (`apps/api/src/key-format.ts`) and hashing (`apps/api/src/auth.ts`'s
  `hashApiKey`) every other management key goes through — no second key
  format or authentication mechanism. Idempotent: `@relay/db`'s new
  `bootstrapFirstProjectAndKey` treats "does any project already exist"
  as this installation's bootstrapped signal (there is no project
  self-service API, so a project can currently only exist via this path
  or direct manual provisioning) and creates nothing on a second call.
  No schema migration — `projects`/`api_keys` were already sufficient.
  `docs/12-DEVELOPMENT.md`'s previous bootstrap instructions were
  actively wrong (they pointed at `POST /api/v1/api-keys`, which 401s
  with no existing key) — corrected, along with README.md's quickstart.
- Source `provider` validation (`apps/api/src/sources/route.ts`): create
  and update now reject any provider value without an implemented
  signature verifier (e.g. `"stripe"`) with the ordinary
  `400 VALIDATION_ERROR`, instead of accepting it and only discovering
  the gap later when every webhook to that source silently 500s at
  ingest time. `@relay/verify` gained `SUPPORTED_PROVIDERS` (currently
  `["generic"]`) as the single source of truth both the Zod schema and
  `getVerifierForProvider` are built from, so the two can never drift
  apart. Existing `"generic"`-provider behavior is unchanged.
- 14 new tests across `packages/db/src/queries/projects.test.ts` (new
  file), `apps/api/src/bootstrap.integration.test.ts` (new file — real
  Postgres/Redis/Fastify, proving bootstrap's generated key actually
  authenticates against a real endpoint, not just that rows were
  inserted), `packages/verify/src/index.test.ts` (new file), and new
  cases in `apps/api/src/sources/route.integration.test.ts` for
  provider rejection on both create and update.
- Immediate scheduling of newly-ingested deliveries
  (`apps/api/src/ingestion/schedule-created-deliveries.ts`, new file):
  closes the first-delivery latency gap where a freshly ingested
  delivery was only ever scheduled into Redis by the next reconciliation
  tick (`RECONCILIATION_INTERVAL_MS`, ~30s default) — the ingestion
  route now schedules every delivery it just created into Redis
  immediately after the transaction commits, using the exact same
  `scheduleDeliveries` primitive reconciliation itself calls. Mirrors
  the route's existing fire-and-forget WebSocket-publish shape exactly
  (`apps/api/src/ws/publish-delivery-event.ts`) and for the same reason:
  the ingest response's latency and success must never depend on Redis
  (docs/02-ARCHITECTURE.md "Ingest path") — a scheduling failure is
  caught, counted (`relay_ingest_schedule_failures_total`, new metric),
  and logged as a warning, never surfaced as a request failure.
  Reconciliation is completely unchanged and remains the recovery
  backstop for whatever this fast path misses (a Redis failure at
  ingest time, a lost/rebuilt Redis, a crash before the schedule call
  runs) — scheduling the same delivery ID through both paths is safe by
  construction (`ZADD` is idempotent per member; already proven by
  `packages/redis/src/scheduler.test.ts`'s "updates the score
  (reschedule) rather than duplicating the member"). No schema change,
  no new environment variable, no change to the delivery state machine,
  lease claiming, retry/backoff, or worker admission. 5 new tests in
  `apps/api/src/ingestion/ingest.integration.test.ts` (real Postgres +
  real Redis): immediate presence in Redis's ready set with no
  reconciliation tick involved, correct fan-out for multi-destination
  events, no scheduling on the duplicate-webhook path, immediate
  scheduling plus a simulated reconciliation re-sync of the same
  delivery never duplicating a ZSET entry, and — the most important
  regression case — ingestion still succeeding, remaining fully durable
  in PostgreSQL, and leaving exactly the shape reconciliation recovers,
  when Redis is entirely unreachable. All 16 pre-existing ingestion
  tests (signature verification, deduplication, zero-destination events,
  raw-body fidelity, WebSocket publication, the database-failure case)
  pass unmodified.
- Worker/API operational hardening: graceful worker shutdown, worker
  `/healthz`/`/readyz`, corrected API `/readyz` semantics, default
  Prometheus runtime metrics on both processes, and a
  `deliveries.event_id` index.
  - Graceful worker shutdown (`apps/worker/src/claim/claim-loop.ts`):
    new `ClaimLoop.stopClaiming()` (halts new candidate polling only,
    leaves active lease renewal loops running) and `ClaimLoop.drain
    (timeoutMs)` (bounded wait for in-flight executions to finish
    naturally, each still renewing its own lease throughout). Wired into
    `apps/worker/src/index.ts`'s shutdown sequence, ahead of the
    existing (unchanged) `stop()`, which remains the force-stop
    fallback if the drain bound is hit — nothing here ever forces a
    PostgreSQL state transition; anything not drained in time is simply
    left for the existing lease-expiry/reaper recovery path, exactly as
    before this PR. New `WORKER_SHUTDOWN_TIMEOUT_MS` env var (default
    30s).
  - Worker `GET /healthz` (liveness, no dependency checks) and
    `GET /readyz` (readiness) added to the existing `/metrics` HTTP
    server (`apps/worker/src/metrics-server.ts`) — no second server.
    The worker's readiness semantics are deliberately *not* copied from
    the API's: the worker requires both PostgreSQL and Redis (it cannot
    execute any delivery without Redis, since destination admission
    fails closed when Redis is unavailable), each check bounded at 2s so
    a hanging dependency still produces a prompt `503`.
  - API `GET /readyz` (`apps/api/src/app.ts`) now requires only
    PostgreSQL — Redis is still checked and reported in the response
    body, but no longer gates the ready/not-ready result, matching
    docs/08-OBSERVABILITY.md's already-documented "ingestion durability
    should not be conceptually dependent on Redis availability" (a
    contradiction this closes, not a new decision — every Redis use on
    the ingest/management path already tolerates Redis being down).
  - `collectDefaultMetrics` (`prom-client`) registered once on each of
    `apps/api` and `apps/worker`'s existing shared `Registry` — process
    memory/CPU/event-loop-lag now appear on both `/metrics` endpoints
    alongside the existing Relay-specific metrics; no second registry,
    no metric renamed or removed.
  - `deliveries_event_id_idx` (`packages/db/src/schema.ts`, migration
    `0005_big_queen_noir.sql`): a plain, non-partial, single-column
    index — `findEventForProject`'s delivery lookup
    (`GET /api/v1/events/:id`) filters only `WHERE event_id = :id`, no
    other predicate or ORDER BY, so no composite/partial index is
    warranted. Verified with `EXPLAIN (ANALYZE, BUFFERS)` against a
    20,000-row seeded table: the planner uses `Index Scan using
    deliveries_event_id_idx`, not a sequential scan.
  - Docs: docs/04-DELIVERY-ENGINE.md's "Reconciliation" section no
    longer attributes lease recovery to reconciliation — that's the
    separate lease reaper loop (a pre-existing doc/code mismatch this
    corrects, not a behavior change). docs/11-OPERATIONS.md gained a
    "Health endpoints" section and names the new env var; its existing
    "Graceful shutdown" worker steps (already accurate before this PR)
    now describe what the code actually implements. docs/08-OBSERVABILITY.md
    and docs/03-DATA-MODEL.md updated to match.
  - Tests: 4 new `ClaimLoop` unit tests (`stopClaiming`/`drain`, fake
    timers, no real infra) plus a new real-Postgres/Redis/HTTP
    integration test file (`apps/worker/src/claim/
    claim-loop-shutdown.integration.test.ts`, 2 tests) proving the
    real `createDeliveryExecutor` path — not a placeholder — actually
    drains and persists correctly, and that a never-completing request
    is bounded rather than hung. New `apps/worker/src/metrics-server.test.ts`
    (11 tests, including two against real PostgreSQL/Redis). Three new
    real-infra `apps/api/src/app.test.ts` `/readyz` cases (Postgres+Redis
    up; Postgres up+Redis down; Postgres down). No apps/worker
    scheduling/admission/retry/circuit-breaker/rate-limiter behavior,
    no delivery state machine, no schema change beyond the one index,
    changed.

### Security

- Raw-body HMAC-SHA256 signature verification for webhook ingestion
  (`packages/verify`'s `generic` provider — see Architecture below),
  operating on the exact raw bytes (ADR-006), with a timing-safe
  comparison. An invalid or missing signature (when one is configured)
  rejects the request entirely — no event or delivery row is created.
- Application-layer encryption (AES-256-GCM, key derived from the
  existing `ENCRYPTION_KEY`) for source signing secrets at rest
  (`apps/api/src/secrets.ts`), per docs/06-SECURITY.md "Secret
  management". Secrets are decrypted only transiently, in memory, to
  verify one request.
- Ingestion payloads are bounded by `INGEST_MAX_BODY_BYTES` (new env var,
  default 1 MiB) and rejected by Fastify while still reading the request
  stream — never buffered unbounded before the limit is enforced.
- Management API authentication (ADR-010): hashed bearer API keys, every
  new endpoint project-scoped server-side, sensitive headers redacted
  from inspection responses, destination signing secrets never returned,
  cross-project resource access returns a uniform `404` (never revealing
  that a resource exists in another project).
- API-key lifecycle hardening (ADR-011): 256-bit CSPRNG secrets, one-time
  plaintext display with no server-side recovery path, uniform `401`
  across unknown/revoked/expired credentials, Redis-coordinated
  authentication rate limiting that fails open (abuse-prevention only,
  never a lockout risk during a Redis outage), and `TRUST_PROXY`
  defaulting to `false` so client IP is never derived from an
  unconditionally-trusted forwarded header.
- WebSocket authentication hardening (ADR-012): no raw API key is ever
  accepted via a URL query parameter (access-log/proxy-log/browser-
  history leakage risk) — a browser client without header support
  authenticates via one bounded-timeout first-message instead. Origin
  validation is deliberately not implemented and documented as not a
  meaningful defense for a bearer-token-authenticated endpoint
  (docs/06-SECURITY.md "WebSocket"), avoiding a false sense of CSRF
  protection. Event payloads never include signing secrets, API keys,
  Authorization headers, cookies, or the raw webhook payload.
- `relay listen`'s `--forward-to` validation (ADR-013): rejects
  malformed URLs, non-http(s) schemes, embedded credentials, and
  fragments; never follows a redirect. Deliberately allows
  localhost/private-network destinations — a documented, intentional
  divergence from the server-side destination SSRF policy
  (docs/06-SECURITY.md "SSRF"), since this is a developer forwarding
  their own traffic to their own machine. Every log call in
  `packages/cli` is checked to never include a raw API key/token —
  `pino`'s redact list is defense-in-depth on top of that.
- Dashboard API-key storage (ADR-014): the plaintext key lives only in
  `sessionStorage` (tab-scoped, cleared on tab close, never shared across
  tabs), never in `localStorage`, never in a URL/query string (including
  the WebSocket connection, which uses ADR-012's first-message auth, not
  a query parameter), and never logged. A `401` from any API call
  immediately clears the stored key. Webhook payloads, response bodies,
  response headers, and destination/source names are always rendered as
  literal text (`<pre>`/text nodes); the dashboard never uses
  `dangerouslySetInnerHTML` or otherwise interprets untrusted content as
  HTML. The dashboard never attempts to "unredact" anything the backend
  already redacted (signing secrets, API key secrets, sensitive headers).
- Source/destination signing secrets (ADR-015): `encryptSecret`
  (`apps/api/src/secrets.ts`, AES-256-GCM, already used one-way by
  ingestion's decrypt path) gets its first production write path —
  plaintext secrets submitted to `POST`/`PATCH /api/v1/sources` and
  `/api/v1/destinations` are encrypted before persistence and never
  returned in any response, on any route, verified by dedicated tests
  asserting the plaintext and the stored ciphertext both never appear in
  a response body. Destination `url` validation is explicitly
  well-formedness-only (no embedded credentials, no fragment,
  `http(s)://` only) with no SSRF/private-network blocking — a
  documented, intentional self-hosted-MVP scope boundary
  (docs/06-SECURITY.md "SSRF"; ADR-015), not an oversight.
- Bootstrap credential handling (`apps/api/src/bootstrap.ts`): the
  plaintext key is generated in-process, hashed before the single
  database write, and printed to the terminal exactly once — never
  logged via `pino`/`request.log` (there is no request; this runs
  outside the Fastify app entirely), never written to disk, never
  passed to `@relay/db` in plaintext form (only the hash and the
  non-secret prefix are). Normal `requireAuth` behavior, project
  isolation, and every other existing authentication guarantee are
  unchanged — bootstrap writes to the same `api_keys`/`projects` tables
  through a new, narrowly-scoped `@relay/db` function
  (`bootstrapFirstProjectAndKey`), not a second authentication path; the
  key it creates authenticates through the exact same `requireAuth` ->
  `findActiveApiKeyByHash` lookup as any other key.

### Architecture

- Outbound HTTP delivery uses Node's built-in `fetch` (undici) rather
  than adding an HTTP client dependency — `AbortController` plus Node
  22's ambient `@types/node` fetch typings already cover bounded
  timeouts, manual redirect handling, and streamed/bounded response
  reading, so nothing the existing stack couldn't do (CLAUDE.md
  "Implementation discipline"). The atomic attempt-commit
  (`recordAttemptOutcome`) intentionally does not go through
  `@relay/core`'s `recordAttemptResult` for its database write — the same
  reasoning `leases.ts` documented for claim/renew/recover applies
  unchanged: `@relay/core` computes the new state (pure, reused as-is),
  but persisting it is a single conditional UPDATE, not a
  read-then-write, to avoid reintroducing the race window that pattern
  exists to close.
- ADR-009: distributed destination concurrency/rate-limit/circuit-breaker
  coordination lives in Redis (ADR-002), each as a small atomic Lua
  script, following the same shape as `packages/db`'s conditional-UPDATE
  lease operations for the same reason — many workers racing over one
  shared resource needs one atomic operation, not a read-then-write. The
  circuit-breaker Lua scripts deliberately re-implement (never call)
  `@relay/core`'s pure transition rules, since Lua cannot invoke
  TypeScript and the OPEN → HALF_OPEN transition plus single-probe
  guarantee must be atomic across racing workers — documented as an
  explicit, narrow exception to "don't duplicate business logic," not an
  oversight; see the ADR for the full reasoning and the trade-off it
  accepts (two places to keep in sync if the policy semantics change).
- ADR-010: management API authentication via hashed bearer API keys — a
  new `api_keys` table, `sha256(rawKey)` looked up per request, reusing
  the same "single indexed lookup, never a client-supplied ID as
  ownership proof" pattern already established for dedup keys and lease
  ownership rather than introducing a new auth framework. Implements the
  authentication primitive only; key issuance/rotation/revocation
  endpoints are explicitly deferred (see the ADR's "Consequences").
- ADR-011: API-key lifecycle and authentication rate limiting, superseding
  ADR-010's deferred items. Rotation is a grace-period model (old key
  stays active, `rotated_to` set) rather than an atomic cutover, chosen to
  avoid breaking in-flight callers that haven't yet picked up a rotated
  key. Authentication rate limiting reuses PR #8's token-bucket Lua
  script under a new key namespace rather than writing a new one, and
  deliberately fails open on Redis unavailability — the inverse of
  ADR-009's fail-closed destination-admission policy — because it is
  abuse-prevention defense-in-depth, not a correctness invariant, and
  failing closed would lock operators out of the management API during a
  Redis outage. Key-management authorization has no role system: any key
  can manage any other key in its own project, a deliberate, documented
  gap rather than an invented partial RBAC (see the ADR's "Consequences").
  A real bug was caught and fixed during this PR's own test-writing: the
  key-prefix rate-limit dimension used `split('_')` to parse
  `relay_<prefix>_<secret>`, but base64url's alphabet legally includes
  `_`, so a prefix or secret containing one silently broke extraction for
  a meaningful fraction of generated keys — fixed with fixed-offset
  slicing (`apps/api/src/key-format.ts`), covered by
  `apps/api/src/key-format.test.ts`.
- ADR-012: WebSocket live delivery events. One global Redis pub/sub
  channel (`relay:events`), not one per project — keeps subscription
  count at exactly one per API instance regardless of project/connection
  count, and means a client can never influence which Redis channel name
  is used (there is only one, never derived from input); each instance's
  broadcaster filters by `projectId` in-process before fanning out to
  its own locally-tracked connections. The broadcaster's Redis connection
  is dedicated — never shared with the connection used for ordinary
  commands (rate limiting, scheduling mirrors), since Redis's protocol
  puts a `SUBSCRIBE`d connection into a mode that rejects normal
  commands. Every publish is fire-and-forget from the worker's delivery
  executor (`void`, never `await`ed) — during this PR's own development,
  an earlier version `await`ed the publish (matching the file's existing
  `scheduleDeliveryFn` convention) and a "Redis unavailable" test caught
  the resulting added latency to delivery execution; the fix documents
  why WebSocket notification and Redis-scheduling-mirror calls
  deliberately use different await postures despite living in the same
  function. `packages/redis` gained a new dependency on `@relay/core`
  (for the pure `DeliveryEvent` type) — a new cross-package edge
  following the existing `packages/verify -> @relay/core` precedent.
- ADR-013: `relay listen` CLI, and extending the WebSocket event
  envelope with `sourceId` — the smallest change that lets a
  project-scoped stream (ADR-012) support source-scoped client-side
  filtering, since every producer already had the value one join away
  (`events.sourceId`, unchanged since the original schema). The CLI
  itself is designed as a pure consumer of existing surfaces
  (WebSocket + REST), never a second delivery backend: forwarding
  failures are logged locally and never reported back to Relay, and
  duplicate suppression is explicitly best-effort/in-memory rather than
  a new piece of durable state. `--forward-to`'s validation is a
  deliberate, documented divergence from the server-side destination
  SSRF policy — localhost/private addresses are the entire point of a
  local development tool, not an oversight. A real reconnect-storm bug
  was caught during this PR's own test-writing: resetting the backoff
  counter on every successful `open` (rather than after the connection
  actually stays open) meant a flapping server would get hammered at
  the base retry delay forever — fixed with a stability window
  (`ws-client.ts`), covered by a dedicated regression test.
- Replay idempotency (`replay_requests`, composite primary key on
  `(original_delivery_id, idempotency_key)`) reuses the exact
  `INSERT ... ON CONFLICT DO NOTHING` + transaction-rollback-on-conflict
  pattern `ingestEvent` already established for dedup-key race-safety
  (`packages/db/src/queries/ingest.ts`), applied to a second entity (the
  new delivery row) created inside the same transaction as the
  idempotency record — a genuine reuse of an existing pattern, not a new
  one.
- ADR-014: the operator dashboard is built on `apps/web`'s existing Vite
  + React + TypeScript stack (not Next.js), per the standing instruction
  to reuse an existing frontend convention rather than introduce a new
  framework. It is a plain consumer of Relay's existing REST/WebSocket
  surface — one new, narrowly-scoped, documented backend endpoint
  (`GET /api/v1/deliveries`) and zero new authentication mechanisms.
  React Query owns server-state caching; a WebSocket event only ever
  triggers a query invalidation, never a direct cache write, so the REST
  API stays the sole source of rendered delivery state (PostgreSQL
  remains the actual source of truth underneath it, unchanged). The dev
  server proxies `/api/*` (Vite's `server.proxy`, including the
  WebSocket upgrade) to `apps/api` rather than adding CORS configuration
  to the backend — the dashboard is same-origin in dev and is expected
  to be deployed the same way (behind a shared reverse proxy) in
  production. No integration tests run against a real `apps/api` server
  in this PR: `apps/api`'s `package.json` `main` is a side-effecting
  server-bootstrap entrypoint with no exported `buildApp`, and adding
  one was judged out of proportion for this change — component/unit
  tests use a mocked `fetch` instead, validated by a manual end-to-end
  smoke test before merge.
- ADR-015: source/destination management completes a gap that had sat
  documented-but-unimplemented in `docs/05-API.md` since the original API
  contract. Soft-delete (`sources.expires_at`, `destinations.disabled_at`)
  was chosen over a real row delete specifically because every FK in
  `schema.ts` is `ON DELETE RESTRICT` — confirmed by inspection before
  writing any route code, not discovered by a failing test — and both
  columns already existed, so this PR required no migration. Destination
  `url` validation deliberately stops at well-formedness, mirroring
  `packages/cli`'s `--forward-to` validator's scope boundary exactly, for
  the same self-hosted-MVP reason documented in `docs/06-SECURITY.md`
  "SSRF". Confirmed by direct inspection of `apps/worker/src/execution/
  destination-admission.ts` that destination config is loaded fresh from
  PostgreSQL per delivery attempt with no caching, so this PR introduces
  no cache-invalidation mechanism and no new Redis coordination — a
  `PATCH` to `maxConcurrency`/`rateLimitRps` just works on the next
  attempt, by construction of code that already existed.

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
- Introduced a `generic` HMAC-SHA256 signature scheme
  (`X-Relay-Signature: sha256=<hex>`) in `packages/verify`. No
  named-provider scheme (Stripe, GitHub, etc.) exists anywhere in the
  project yet, so this isn't a documented decision being changed — it's
  new, provisional convention needed to make "a source with signature
  verification configured" concretely implementable and testable in this
  PR. `getVerifierForProvider` returns `null` for any other provider
  value, and ingestion treats a configured-but-unimplemented provider as a
  fail-closed `500`, not a silent skip.
- Resolved the previously-flagged open design item "dedup-key
  derivation" for the `generic` provider: the `Idempotency-Key` HTTP
  header, when present, is the dedup key; absent, the event has none and
  is independently processable. Documented in
  `apps/api/src/ingestion/dedup-key.ts` as provisional — a future
  provider-specific strategy (e.g. reading a parsed body field) isn't
  precluded.
- `sources.signing_secret_ciphertext` and `events.signature_valid`
  became nullable (new migration `0001`): docs/03-DATA-MODEL.md didn't
  state nullability for either, and the original schema PR made both
  `NOT NULL` without accounting for "a source with no verification
  configured" — a case this PR's ingestion flow needs to represent.
  `signature_valid` is `true` (verified) or `null` (not applicable);
  `false` is never actually persisted under the current design, since an
  invalid signature rejects the request before any event row is created
  — the column allows it only defensively.
- Resolved a header-persistence ambiguity: ingestion stores the complete
  raw request headers as received (needed for signature-verification
  fidelity, audit, and future downstream-delivery forwarding), but never
  writes header values to structured logs (only counts/sizes) —
  reconciling docs/06-SECURITY.md's "Default logs do not contain ...
  Authorization ... Cookie" (a logging rule) with "Inspection APIs should
  redact configured sensitive headers" (implying storage keeps the
  originals for a later read-time redaction layer, not yet built). A
  configurable redact-at-rest policy remains an open item, not decided
  here.
- Established Redis as a recoverable scheduling/coordination layer with
  PostgreSQL as the sole source of truth (ADR-001, ADR-002): nothing in
  `packages/redis`'s scheduling API encodes delivery status, and every
  Redis-returned candidate is explicitly documented as a coordination
  hint, not an authoritative claim — the future delivery worker (next
  PR) must still perform the conditional PostgreSQL `UPDATE ... WHERE
  status = 'pending' ...` transition before treating a claimed ID as
  owned (docs/04-DELIVERY-ENGINE.md "Authoritative claim").
  `claimReadyDeliveries`' atomic ZRANGEBYSCORE+ZREM Lua script implements
  exactly the "candidate selection/removal should be atomic" language
  from ADR-002/docs/04, and removal (not a visibility-timeout bump) was
  chosen deliberately to match that wording — recovery of a
  claimed-but-never-processed delivery is reconciliation's job, not the
  claim script's.
- Reconciliation interval (30s), horizon (5min), and batch size (500)
  are development defaults, not values the architecture mandates —
  docs/04-DELIVERY-ENGINE.md requires a reconciler to exist but doesn't
  specify these numbers. Documented in `apps/worker/src/env.ts`; the
  invariant they protect (every pending delivery eventually becomes
  schedulable) holds for any reasonable choice of these values.
- `relay_reconciliation_*` metric names extend the established `relay_`
  Prometheus naming convention rather than reusing anything from
  docs/08-OBSERVABILITY.md's "Metrics" section verbatim — that doc has
  no "Reconciliation" subsection. `relay_scheduler_claims_total` and the
  lease-expiration/recovery counters it does name are intentionally NOT
  registered yet: nothing in this PR runs a continuous claim loop (that
  arrives with the delivery worker), and an always-zero counter would be
  misleading instrumentation.
