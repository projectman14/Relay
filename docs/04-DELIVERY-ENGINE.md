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

A newly-ingested delivery is scheduled immediately, right after its
PostgreSQL transaction commits (docs/02-ARCHITECTURE.md "Ingest path") —
this is the normal, fast path; a delivery does not wait for
reconciliation under ordinary operation. Reconciliation (below) is the
recovery/correctness backstop for whatever this fast path misses (a
Redis failure at ingest time, a lost/rebuilt Redis, a process crash
before the schedule call runs), not the primary way scheduling happens.
Scheduling the same delivery ID through both paths is safe: `ZADD`
against the `relay:scheduled` sorted set is idempotent per member, so a
repeat call only updates a score, never creates a duplicate entry.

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
- is recovered after expiry by the lease reaper (a dedicated periodic
  loop, `apps/worker/src/reaper/lease-reaper-loop.ts` — a separate
  mechanism from reconciliation below, on its own interval).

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
scheduling state. It is the recovery/correctness backstop behind
immediate ingest-time scheduling (see "Scheduler" above) — normal
operation does not depend on it to make a delivery schedulable in the
first place, only to repair what the fast path missed.

It should:
- re-enqueue pending work that is due and absent from Redis;
- ignore/remove stale Redis entries;
- avoid duplicating durable deliveries.

Recovering expired leases is a separate mechanism — the lease reaper
(see "Lease lifecycle" above), not reconciliation. The two loops run
independently, on independent intervals, and neither depends on the
other; together they cover "a due delivery is missing from Redis" and
"a claimed delivery's lease expired without being renewed or released."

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

## Dead letter queue

Implemented. The DLQ is a logical/operator view over `deliveries.status =
'dead'` — not a second physical queue (docs/05-API.md `GET /api/v1/dlq`).
A `dead` delivery is otherwise an ordinary delivery row; nothing marks it
for a separate storage location.

## Replay

Implemented (ADR-007, ADR-009's admission ordering applies unchanged).
`POST /api/v1/deliveries/:id/replay` (docs/05-API.md).

```text
original delivery
       ↓
create NEW delivery (same event, same destination)
       ↓
new delivery.replayed_from = original delivery ID
       ↓
new delivery.status = pending, attempt_count = 0
       ↓
normal Redis scheduling → normal PostgreSQL claim/lease →
normal destination admission (circuit/rate/concurrency) →
normal HTTP executor → normal attempt persistence →
normal success/retry/dead
```

Replay never rewrites the original delivery (ADR-007) — its status,
`attempt_count`, and attempt history remain exactly as they were. The new
delivery is otherwise an entirely ordinary `pending` delivery: nothing in
the scheduler, claim/lease layer, destination admission, or HTTP executor
special-cases "this delivery came from a replay." A replayed delivery is
fully subject to the same circuit/rate-limit/concurrency controls and the
same retry policy as any other delivery, starting from `attempt_count = 0`
— it does not inherit the original's exhausted attempt count.

### Eligibility

Only `failed` and `dead` deliveries may be replayed. `pending`,
`in_flight`, and `paused` are already schedulable or in-progress through
the normal pipeline. `succeeded` is deliberately excluded — replaying a
successful delivery is a distinct "re-send" concept the product hasn't
specified, and conservatively excluding it avoids inventing that decision
here. An ineligible replay attempt returns `409` and never mutates the
original delivery.

### Idempotency

`Idempotency-Key` is required (docs/05-API.md). The same
`(originalDeliveryId, idempotencyKey)` pair always produces the same
replay delivery, enforced by a durable table
(`replay_requests`, primary key `(original_delivery_id,
idempotency_key)`) and a single atomic transaction — never an in-memory
map, so this holds across multiple API instances and survives a process
restart. See `packages/db/src/queries/replay.ts` for the exact mechanism
(an `INSERT ... ON CONFLICT DO NOTHING` racing the new delivery's own
insert inside one transaction, rolled back entirely on conflict so no
orphan delivery is ever created).

### Replay of a replay

Lineage always points to the root original, never chains:

```text
D1 = original
D2 = replay(D1)   → D2.replayed_from = D1
D3 = replay(D2)   → D3.replayed_from = D1   (not D2)
```

This keeps `replayed_from` answering "what is this delivery ultimately a
retry of," rather than requiring a caller to walk a chain to find the
root.

### Redis failure behavior

The new delivery is committed to PostgreSQL first; mirroring it into
Redis is best-effort and never part of the replay transaction. If Redis
scheduling fails, the delivery is already durably `pending` with a
correct `next_attempt_at` — reconciliation recovers it on its normal
schedule, exactly as for any other delivery missing from Redis.

## WebSocket live events (ADR-012)

Every state machine transition above (`PENDING -> IN_FLIGHT`, `IN_FLIGHT
-> SUCCEEDED/FAILED/PENDING/DEAD`) has a corresponding best-effort
WebSocket notification (`delivery.pending`, `delivery.in_flight`,
`delivery.succeeded`, `delivery.failed`, `delivery.dead`), published
strictly after the transition's PostgreSQL transaction commits, never
before and never as part of it. A replay's new delivery additionally
publishes `delivery.replayed` at creation, identifying both the new
delivery and the original it was replayed from; every subsequent
transition of that new delivery publishes the same normal events as any
other delivery — replay is not a distinct notification path.

This is a live read-model/notification convenience only. None of the
guarantees in this document (durable ingest, at-least-once delivery,
crash recovery, replay lineage) depend on WebSocket or Redis pub/sub
being available. See ADR-012 and docs/05-API.md "WebSocket" for the full
design and wire contract.
