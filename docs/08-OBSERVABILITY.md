# Relay — Observability

## Logs

Use structured JSON logging.

Core fields:
- timestamp;
- level;
- service;
- requestId;
- eventId;
- deliveryId;
- destinationId;
- operation;
- durationMs;
- errorCode.

Do not use high-cardinality values as metrics labels merely because they are
useful in logs.

## Metrics

### Ingest
- `relay_ingest_requests_total`
- `relay_ingest_errors_total`
- `relay_ingest_duration_seconds`
- `relay_ingest_payload_bytes`
- `relay_ingest_schedule_failures_total` — post-commit Redis scheduling
  failures for newly-created deliveries; never an ingestion failure (the
  HTTP response already succeeded by the time this can occur) —
  reconciliation recovers these on its normal interval.

### Delivery
- `relay_deliveries_total`
- `relay_delivery_duration_seconds`
- `relay_delivery_attempts_total`
- `relay_delivery_retries_total`
- `relay_delivery_failures_total`

### Scheduler/leases
- `relay_scheduler_ready_deliveries`
- `relay_scheduler_lag_seconds`
- `relay_scheduler_claims_total`
- `relay_lease_expirations_total`
- `relay_lease_recoveries_total`

### Destination controls
Implemented (ADR-005, ADR-009) as `relay_destination_*`, no destination ID
or URL in any label:
- `relay_destination_concurrency_acquire_total`
- `relay_destination_concurrency_rejected_total`
- `relay_destination_rate_limit_rejected_total`
- `relay_destination_circuit_open_total`
- `relay_destination_circuit_half_open_total`
- `relay_destination_circuit_transitions_total` (label: `transition`,
  bounded 4-value enum)
- `relay_destination_admission_latency_seconds`

### DLQ / Replay
Implemented, documented non-silent extensions (docs/08-OBSERVABILITY.md
doesn't yet name these), bounded labels only — never delivery/event ID:
- `relay_dlq_entries_total` — total DLQ entries served across all
  `GET /api/v1/dlq` responses (a running total, not a live gauge of
  current DLQ size).
- `relay_delivery_replays_total` (label: `outcome` = `created` |
  `idempotent`) — successful replay calls.
- `relay_delivery_replay_failures_total` (label: `reason` =
  `redis_schedule_failed` | `internal_error`) — genuine failures, not
  business rejections (ineligible/not-found are not counted here — see
  the `409`/`404` responses themselves).

### API keys / authentication (ADR-011)
Implemented, documented non-silent extensions, bounded labels only —
never a key id, prefix, hash, or IP address:
- `relay_api_key_created_total`
- `relay_api_key_revoked_total` — only actual revocations; idempotent
  repeat calls are not counted again.
- `relay_api_key_rotated_total`
- `relay_authentication_failures_total` (label: `reason`, bounded to
  `missing_or_invalid_credential` — never distinguishes unknown from
  revoked from expired, matching the uniform 401 response).
- `relay_authentication_rate_limited_total`

### WebSocket (ADR-012)
Implemented, bounded labels only (`reason` values are fixed small
enums) — never a project id, delivery id, event id, API key, or URL:
- `relay_websocket_connections_total` — connections accepted
  (authenticated and registered).
- `relay_websocket_active_connections` (gauge).
- `relay_websocket_connections_rejected_total` (label: `reason` =
  `unauthenticated` | `rate_limited` | `connection_limit_total` |
  `connection_limit_project`).
- `relay_websocket_events_published_total` — a producer (ingestion, the
  delivery executor, replay) successfully publishing to the Redis
  channel.
- `relay_websocket_publish_failures_total` — a producer's publish
  attempt failed (Redis unavailable/errored).
- `relay_websocket_events_dropped_total` (label: `reason` =
  `slow_consumer` | `send_error`) — the broadcaster could not forward an
  event to one specific connection; distinct from publish failures.
- `relay_websocket_disconnects_total` (label: `reason` = `client_close`
  | `heartbeat_timeout` | `slow_consumer` | `server_shutdown` |
  `auth_timeout` | `error`).
- `relay_websocket_broadcast_duration_seconds` — time to fan out one
  Redis pub/sub message to all matching local connections.

`apps/worker` registers its own `relay_websocket_events_published_total`
/ `relay_websocket_publish_failures_total` under the same names (its own
`/metrics` endpoint, own `Registry` instance — no double-counting across
processes).

### Runtime
- process memory;
- CPU where available;
- Node event-loop lag.

Registered via `prom-client`'s `collectDefaultMetrics` on both `apps/api`
and `apps/worker`'s shared registry (one call each, alongside the
existing Relay-specific metrics on the same `/metrics` endpoint — never
a second registry).

## Metric cardinality

Do not label metrics with:
- event ID;
- delivery ID;
- request ID;
- arbitrary URL;
- arbitrary error message.

These belong in logs.

## Health

`/healthz` answers "is this process alive?"

`/readyz` answers "is this runtime ready for the work it is responsible for?"

Readiness should be designed per runtime rather than blindly requiring every
dependency for every process. In particular, ingestion durability should not
be conceptually dependent on Redis availability.

Both `apps/api` and `apps/worker` implement this. `apps/api`'s `/readyz`
requires only PostgreSQL — Redis is checked and reported in the response
body but never gates the ready/not-ready result, since every Redis use on
the ingest/management path (post-commit scheduling, replay scheduling,
auth rate limiting, WebSocket events) already tolerates Redis being down.
`apps/worker`'s `/readyz` requires both PostgreSQL and Redis — unlike the
API, the worker genuinely cannot do its job (claim or execute a delivery)
without Redis, since destination admission fails closed when Redis is
unavailable (docs/04-DELIVERY-ENGINE.md "Redis failure policy"). Each
dependency check the worker's `/readyz` performs is bounded (2s), so a
reachable-but-hanging dependency still produces a prompt `503` rather
than blocking the request indefinitely.

## Request correlation

Every request gets a request ID. Internal logs include it where relevant.

## Alert candidates

Future production alerts:
- ingest p95/p99 elevated;
- sustained scheduler lag;
- lease expirations increasing;
- database errors;
- Redis errors;
- high destination failure rate;
- circuit breakers opening;
- worker saturation;
- event-loop lag.
