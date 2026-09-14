# ADR 002 — Redis Sorted Set for Scheduling

## Status
Accepted

## Decision
Use a Redis sorted set keyed by scheduled execution time.

Member:
`delivery_id`

Score:
`next_attempt_at`

Atomic Lua primitives are used where multiple workers could race.

## Consequence
Fast scheduling, but Redis cannot be the durable queue of record. PostgreSQL
reconciliation remains mandatory.
