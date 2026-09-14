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
- circuit state transitions;
- concurrency acquisition failures;
- rate-limit waits.

### WebSocket
- active connections;
- broadcast batches;
- messages;
- dropped/coalesced notifications.

### Runtime
- process memory;
- CPU where available;
- Node event-loop lag.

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
