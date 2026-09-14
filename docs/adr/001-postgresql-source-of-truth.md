# ADR 001 — PostgreSQL as Source of Truth

## Status
Accepted

## Context
Relay needs durable event and delivery state while Redis may be unavailable
or lose volatile state.

## Decision
PostgreSQL is authoritative for durable state. Redis is rebuildable.

## Consequences
Positive:
- durable ingest;
- transactional event + delivery creation;
- recoverability after Redis loss;
- authoritative audit history.

Trade-off:
- scheduler paths need PostgreSQL coordination;
- reconciliation is required.
