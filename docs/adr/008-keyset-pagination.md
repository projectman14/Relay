# ADR 008 — Keyset Pagination

## Status
Accepted

## Decision
Event and attempt history use opaque cursor/keyset pagination.

## Rationale
OFFSET becomes increasingly expensive and unstable as large histories change.
Keyset pagination uses indexed sort keys and remains predictable for live data.
