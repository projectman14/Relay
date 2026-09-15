# ADR 009 — Distributed Destination Admission Coordination

## Status
Accepted

## Context
ADR-005 requires each destination to have its own concurrency budget, rate
limit, and circuit breaker, so one slow or failing destination can never
starve another. Relay runs as a fleet of worker processes, so these budgets
must hold across the whole fleet, not per-process — an in-memory semaphore
in each worker cannot enforce a fleet-wide `max_concurrency`.

`packages/core`'s circuit-breaker state machine (from the core delivery PR)
is pure: it decides transitions given a state and a failure count, but does
not track failure counts itself, own timers, or coordinate which worker
gets to run a half-open probe across processes. Those are explicitly
Redis/worker concerns left to a later PR.

## Decision
Coordinate destination concurrency, rate limiting, and circuit-breaker
state in Redis (ADR-002 already establishes Redis as the rebuildable
coordination layer; PostgreSQL remains the source of truth for the
delivery itself — ADR-001). Each control is a small, atomic Redis/Lua
primitive in `packages/redis`, consumed by a single admission-ordering
module in `apps/worker` (`destination-admission.ts`):

```
circuit admission → rate-limit admission → concurrency admission → HTTP execution
```

Concurrency uses a per-destination sorted set of expiring acquisition
tokens (crash recovery: expired tokens are pruned lazily on the next
acquisition attempt, no separate reaper). Rate limiting is a token bucket
per destination, admitting exactly the requested burst then the sustained
rate. The circuit breaker's OPEN → HALF_OPEN transition and single-probe
guarantee are one atomic Lua script, so concurrent workers can never both
believe they hold the probe; the probe lock itself expires, so a crashed
prober never leaves the circuit stuck in HALF_OPEN.

The circuit breaker's Lua scripts re-implement (rather than call)
`packages/core`'s transition rules. This is a deliberate, narrow exception
to "don't duplicate business logic": Lua cannot invoke TypeScript, and the
transition must be atomic across racing workers — a "read state, call
`packages/core`, write state" sequence from JS would reintroduce exactly
the race a single atomic operation exists to close (the same reasoning
`packages/db`'s conditional-UPDATE lease operations already established
for delivery leases). Both must be kept in sync if the policy semantics
change.

A rejection by any control is never treated as an HTTP failure or an
attempt. The delivery's PostgreSQL lease is released immediately (never
held while waiting for capacity) and rescheduled — precisely, where the
control provides a computed wait (rate limiter, circuit cooldown), or a
short bounded delay otherwise (concurrency full) — never a hot loop.

If Redis is unavailable, admission fails **closed**: the delivery is
treated as rejected and rescheduled rather than executed unmetered or
left holding a lease indefinitely. This does not compromise PostgreSQL
correctness — the same posture ADR-002 already takes for scheduling.

`destinations.circuit_state`/`circuit_opened_at` (existing, previously
unused columns) are best-effort mirrored on transitions for external
inspection continuity only; they are never read back to make an admission
decision.

## Rationale
A conditional-UPDATE-style single atomic operation is the established
pattern in this codebase (PostgreSQL leases) for exactly this class of
problem — many workers racing over one shared resource — and Redis/Lua
provides the equivalent primitive for coordination state that doesn't need
PostgreSQL's durability guarantees. Reusing that shape here keeps the
system's concurrency-control story consistent rather than introducing a
second, different mechanism.

## Consequences
- Admission decisions require a Redis round trip before HTTP execution;
  kept to a small number of Lua scripts (one per control, combined where
  atomicity requires it) rather than one round trip per sub-step.
- Circuit-breaker transition rules exist in two places (`packages/core`
  and the Lua scripts) that must be kept semantically aligned by hand —
  an explicit, accepted trade-off, not an oversight.
- A Redis outage reduces destination throughput (fails closed) rather than
  either corrupting delivery state or allowing unmetered traffic; this
  trades availability for safety during a Redis outage, consistent with
  the rest of the architecture's Redis-failure posture.
