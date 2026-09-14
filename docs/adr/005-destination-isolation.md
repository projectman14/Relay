# ADR 005 — Per-Destination Isolation

## Status
Accepted

## Decision
Every destination has its own concurrency and rate budget and participates in
a circuit breaker.

## Rationale
A slow or failing endpoint must not create head-of-line blocking for healthy
destinations.
