# Relay — System Overview

## Product statement

Relay is a self-hosted webhook reliability boundary:

**Provider → Relay → Application**

It verifies inbound webhooks, deduplicates provider retries, durably records
events and delivery intent, asynchronously delivers to destinations, retries
recoverable failures, isolates unhealthy destinations, and exposes an
operational inspector with replay.

## Initial operating mode

The first production mode is inbound webhooks.

Outbound application-to-customer fan-out is intentionally deferred, but the
delivery model is designed around a generic `event × destination` abstraction
so that future outbound support does not require rewriting the delivery engine.

## Core properties

### Durable ingest

Relay acknowledges a webhook only after PostgreSQL commits:
- the immutable event;
- every delivery that should exist for that event.

### Asynchronous delivery

Destination HTTP calls never occur on the provider request's critical path.

### At-least-once semantics

A destination may receive the same logical event more than once if Relay loses
the knowledge of a successful HTTP response during a crash window.

Destination applications should therefore use an idempotency key such as the
Relay event/delivery identifier.

### Rebuildable scheduling

Redis improves scheduling latency and distributed coordination. PostgreSQL
retains the durable state required to reconstruct Redis scheduling state.

## Component map

```mermaid
flowchart TB
    Provider --> API[Relay API]
    API --> Verify[Signature Verification]
    Verify --> DB[(PostgreSQL)]
    DB --> Schedule[Scheduling/Reconciliation]
    Schedule --> Redis[(Redis)]
    Redis --> Worker[Delivery Workers]
    Worker --> Limits[Destination Limits]
    Limits --> HTTP[Destination HTTP]
    API --> Stream[WebSocket Stream]
    DB --> Inspector[Management API]
    Inspector --> Web[React Inspector]
    CLI[Relay CLI] --> API
```

## Runtime model

API and worker are separate runtime processes. They may use the same container
image with different entrypoints.

This provides:
- independent resource profiles;
- independent scaling;
- worker failures that do not necessarily terminate the API;
- clearer operational ownership.

## Durable data model

```text
Project
 ├── Source
 │    └── Event
 │         └── Delivery ──> Destination
 │                └── Attempt
 └── Destination
```

An event is immutable. A delivery is mutable operational state. Attempts are
append-oriented execution history.

## What Relay does not promise

Relay does not promise:
- exactly-once delivery to arbitrary HTTP endpoints;
- infinite payload sizes;
- automatic trust of arbitrary destination URLs;
- guaranteed zero duplication;
- durable retention forever;
- managed SaaS billing/multi-tenant features in the initial release.
