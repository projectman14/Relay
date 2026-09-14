# ADR 006 — Raw Bytes Are Canonical for Verification

## Status
Accepted

## Decision
Capture the raw request body before parsing and verify provider signatures over
those exact bytes.

## Rationale
Re-serializing JSON can change the signed representation. Raw bytes also give
Relay an immutable canonical payload for inspection/replay.
