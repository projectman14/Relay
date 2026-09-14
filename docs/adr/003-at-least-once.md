# ADR 003 — At-Least-Once Delivery

## Status
Accepted

## Context
A destination can process an HTTP request before Relay records the response.
A worker crash in that interval can cause a second execution.

## Decision
Relay provides at-least-once delivery.

## Consequence
Destination integrations should be idempotent. Relay exposes stable event and
delivery identifiers to make this practical.
