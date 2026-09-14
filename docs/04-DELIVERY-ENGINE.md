# Relay — Delivery Engine Specification

## State machine

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> IN_FLIGHT: durable lease
    IN_FLIGHT --> SUCCEEDED: 2xx
    IN_FLIGHT --> FAILED: non-retryable response
    IN_FLIGHT --> PENDING: retryable failure
    IN_FLIGHT --> DEAD: retry exhausted
    IN_FLIGHT --> PENDING: lease expiry
    PENDING --> PAUSED: circuit open
    PAUSED --> PENDING: half-open/allowed
```

## Scheduler

Redis sorted set:
- key: `relay:scheduled`
- score: Unix timestamp derived from `next_attempt_at`
- member: `delivery_id`

A scheduler loop retrieves ready candidates.

Candidate selection/removal should be atomic where multiple workers can race.

## Authoritative claim

A candidate is not owned merely because Redis returned it.

The worker must perform a conditional PostgreSQL transition:

```sql
UPDATE deliveries
SET
  status = 'in_flight',
  lease_owner = :worker,
  lease_expires_at = :expiry
WHERE id = :id
  AND status = 'pending'
  AND next_attempt_at <= now()
RETURNING ...;
```

Zero rows means the candidate is stale or already claimed.

## Lease lifecycle

Lease:
- has a unique worker owner identifier;
- has an expiry;
- may be renewed while a bounded request is executing;
- is recovered after expiry.

Lease expiry is not itself an HTTP failure.

## Attempt lifecycle

Only actual outbound executions create attempts.

A lease acquisition alone does not increment `attempt_count`.

An attempt records:
- start;
- HTTP/network result;
- duration;
- response metadata within bounded limits.

The delivery state and attempt history must be updated consistently.

## Result classification

### Success
2xx → `SUCCEEDED`.

### Permanent failure
Most 4xx → `FAILED` with no automatic retry.

### Retryable
- 408
- 425
- 429
- 5xx
- network failures
- timeouts

→ retry while policy permits.

### Exhaustion
Retryable failure with no remaining attempts → `DEAD`.

## Backoff

Use configurable exponential backoff with jitter.

Initial policy target:
- 5s
- 30s
- 2m
- 10m
- 30m
- 2h
- 6h
- 12h

The policy is configuration, not hard-coded worker behavior.

`Retry-After` is honored when valid, subject to configured bounds.

## Destination concurrency

A destination has a distributed concurrency budget.

Acquire the budget before making the HTTP call. Release it in all terminal paths.

## Rate limiting

Use a distributed limiter so multiple worker processes collectively respect
the destination's configured rate.

## Circuit breaker

```text
CLOSED
  |
  | repeated failures
  v
OPEN
  |
  | cool-down
  v
HALF_OPEN
  |             |
 success       failure
  |             |
  v             v
CLOSED         OPEN
```

When open, new execution should be suppressed or paused according to the
delivery scheduling policy.

## Reconciliation

A reconciler periodically compares authoritative PostgreSQL state with
scheduling state.

It should:
- re-enqueue pending work that is due and absent from Redis;
- recover expired leases;
- ignore/remove stale Redis entries;
- avoid duplicating durable deliveries.

## Important crash window

```text
Destination receives request
          ↓
Worker crashes
          ↓
Relay has not persisted success
          ↓
Lease expires
          ↓
Delivery is retried
```

This can duplicate the HTTP request. It is expected under at-least-once
semantics.
