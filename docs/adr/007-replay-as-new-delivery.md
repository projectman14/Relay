# ADR 007 — Replay Creates a New Delivery

## Status
Accepted

## Decision
Replay never rewrites the original delivery. It creates a new delivery with
`replayed_from` lineage.

## Rationale
Original execution history remains truthful and auditable. Replays become
independent state machines.
