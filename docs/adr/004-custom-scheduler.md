# ADR 004 — Explicit Scheduler Instead of BullMQ

## Status
Accepted

## Decision
Implement the core scheduling/lease/reconciliation model directly using
PostgreSQL + Redis/Lua.

## Rationale
Scheduling correctness, crash recovery, retry semantics, and destination
isolation are central engineering concerns of Relay. Hiding them behind a queue
library would make the key guarantees harder to reason about and demonstrate.
