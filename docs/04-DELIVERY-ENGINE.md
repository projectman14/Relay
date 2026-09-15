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

## Destination admission (concurrency, rate limiting, circuit breaker)

Implemented (ADR-005, ADR-009). One slow or failing destination must not
starve any other destination's progress — this is the load-bearing
invariant every rule below exists to protect, and it is proven directly by
tests that run two destinations concurrently and assert one's health is
unaffected by the other's failure.

Three independent, per-destination, Redis-coordinated controls gate
whether a claimed delivery may execute an HTTP request, checked in this
order — cheapest/most-likely-to-reject first, and always before occupying
a concurrency slot:

```text
circuit admission → rate-limit admission → concurrency admission → HTTP execution
```

Coordination lives in Redis because this is a distributed system: an
in-memory semaphore per worker process cannot enforce a fleet-wide limit
(five workers each allowing 5 concurrent requests would let a
`max_concurrency = 5` destination run 25). PostgreSQL remains the source
of truth for the delivery itself; none of this admission state is
authoritative delivery state.

A rejection by any control is **not** an HTTP failure: no attempt row is
created, `attempt_count` is not incremented, and no circuit-breaker signal
is recorded. The worker must not hold the delivery's PostgreSQL lease
while waiting for capacity — a rejection immediately releases the lease
(the same ownership-aware conditional `UPDATE` as every other lease
operation) and reschedules the delivery for a later `next_attempt_at`
appropriate to the rejection reason, never a hot loop.

### Destination concurrency

`destinations.max_concurrency` slots are tracked per destination in a
Redis sorted set: member = an opaque per-acquisition token, score = the
slot's expiry time. Acquisition atomically prunes expired members (a
crashed worker's slot is never held past its lease) before checking the
count against the limit — no separate reaper process is needed, since
pruning happens inline on the next acquisition attempt for that
destination. The slot is always released in every terminal path
(success, failure, or an unexpected error), and its lease exceeds the
bounded HTTP execution time it covers as a backstop against a release
that never runs.

### Rate limiting

A token bucket per destination, coordinated in Redis. `rate_limit_rps = R`
means sustained throughput of ~R requests/sec, with a burst allowance up
to the bucket's capacity (`R × RATE_LIMIT_BURST_MULTIPLIER`, default
multiplier `1` — burst up to one second's worth of tokens, then sustained
at `R`). `rate_limit_rps = NULL` (the schema's existing "unset" value)
disables rate limiting for that destination entirely — no Redis call is
made. Rejection returns a precise wait computed from the actual token
deficit, used directly as the delivery's reschedule delay.

Admission happens **before** a concurrency slot is acquired — a
rate-limited delivery must never reserve capacity it isn't about to use.

### Circuit breaker

The pure CLOSED/OPEN/HALF_OPEN state machine lives in `packages/core`
(unchanged by this feature). This section is the distributed coordination
around it — applying those transitions atomically across concurrently
racing workers hitting the same destination, which the pure functions
(single-process, take failure counts as external input) cannot do alone.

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

State is coordinated in Redis, per destination. Only failures that
indicate a destination/system problem count toward opening the circuit —
network errors, timeouts, and retryable HTTP statuses (408, 425, 429,
5xx: the same set `@relay/core`'s classification already treats as
retryable). An ordinary application-level 4xx (a destination reachable
and responding, just rejecting the payload) is circuit-neutral: it
neither opens nor helps close the circuit. A success while `CLOSED`
resets the consecutive-failure count.

When open, no HTTP request is made at all until the cooldown elapses.
Once it does, exactly one worker is granted a half-open probe — an atomic
Redis lock, held for a bounded lease so a worker that crashes mid-probe
never leaves the circuit stuck in `HALF_OPEN` with nobody able to probe
again. A successful probe closes the circuit; a failed probe reopens it
immediately (no second cooldown wait).

`destinations.circuit_state`/`circuit_opened_at` (existing columns) are
best-effort mirrored on every transition, for external inspection
continuity only — never read back to make an admission decision.

### Redis failure policy

If Redis is unavailable, admission control fails **closed**: the relevant
check is treated as a rejection (bounded reschedule delay, no HTTP
executed) rather than silently allowing unmetered traffic through or
crashing the delivery's PostgreSQL state. A durable delivery's own status
is never put at risk by a Redis outage — the same posture ADR-002
establishes for scheduling generally.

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
