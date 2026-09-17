# Relay — Architecture Decision & Component Design

## 1. Architectural principles

### PostgreSQL is authoritative

PostgreSQL owns durable state:
- projects;
- sources;
- destinations;
- events;
- deliveries;
- attempts;
- API credentials/metadata as applicable.

### Redis is disposable

Redis owns:
- scheduled candidate lookup;
- distributed coordination;
- destination concurrency/rate limiting primitives;
- pub/sub for live UI notifications.

Redis data must be reconstructable from PostgreSQL where correctness requires it.

## 2. Ingest path

```mermaid
sequenceDiagram
    participant P as Provider
    participant A as API
    participant V as Verify
    participant DB as PostgreSQL
    participant R as Redis

    P->>A: POST /in/:sourceId
    A->>A: Enforce size limit + capture raw bytes
    A->>V: Verify raw bytes
    V-->>A: valid/invalid
    A->>DB: BEGIN
    A->>DB: INSERT event
    A->>DB: INSERT intended deliveries
    A->>DB: COMMIT
    A-->>P: 200 OK
    A->>R: Schedule pending deliveries
```

If Redis is unavailable after commit, the provider still receives success
because the durable work exists in PostgreSQL. The scheduling step
itself is fire-and-forget from the response's point of view — it never
blocks or conditions the HTTP response on Redis succeeding — and a
missed or failed attempt is recovered by reconciliation
(docs/04-DELIVERY-ENGINE.md "Reconciliation") on its normal interval, so
immediate scheduling is a latency optimization on top of that existing
guarantee, not a new durability dependency.

## 3. Delivery path

```mermaid
sequenceDiagram
    participant R as Redis
    participant W as Worker
    participant DB as PostgreSQL
    participant D as Destination

    W->>R: claim ready candidate atomically
    R-->>W: candidate
    W->>DB: conditional PENDING → IN_FLIGHT lease
    DB-->>W: lease granted
    W->>D: HTTP request
    D-->>W: response/error
    W->>DB: persist attempt + state decision
    W->>R: schedule next attempt if needed
```

The PostgreSQL transition is authoritative. Redis candidate acquisition is an
optimization/coordination step.

## 4. Crash recovery

```text
IN_FLIGHT
   |
   | lease_expires_at < now
   v
PENDING
   |
   v
re-scheduled
```

A lease sweeper/reconciler repairs work stranded by worker failure.

## 5. API/worker separation

API:
- low latency;
- ingestion;
- management;
- WebSocket;
- authentication.

Worker:
- outbound network;
- retries;
- scheduling;
- concurrency;
- recovery.

This prevents a worker saturation event from automatically becoming an API
latency incident.

## 5a. WebSocket live events (ADR-012)

```text
delivery state change (API or worker, after PostgreSQL commit)
       |
       v
  Redis pub/sub (relay:events, one global channel)
       |
       v
each API instance's broadcaster (dedicated subscriber connection)
       |
       v
that instance's own authenticated, project-scoped connections
```

`GET /api/v1/events/stream` is a live notification/read-model channel
only — never a source of truth, never on the correctness path of
ingestion, delivery execution, retries, DLQ, or replay. If WebSocket,
Redis pub/sub, or every connected client is unavailable, every other
part of the system keeps working identically. See ADR-012 for the full
design; docs/05-API.md "WebSocket" for the wire contract.

## 6. Destination isolation

```text
Global worker capacity
       |
       +-- Destination A semaphore
       +-- Destination B semaphore
       +-- Destination C semaphore
```

Per-destination controls:
- max concurrent requests;
- rate limit;
- circuit breaker.

A global pool alone is insufficient because one slow endpoint can otherwise
consume all workers.

## 7. Data ownership

`events` are immutable facts.

`deliveries` are operational state machines.

`attempts` are historical execution records.

The original delivery is never rewritten into a replay. Replay creates another
delivery with lineage to the original.

## 8. Consistency strategy

Where atomicity is required:
- use PostgreSQL transactions;
- use database constraints;
- use conditional state transitions.

Where latency/coordination matters:
- use Redis;
- make Redis state reconstructable.

Do not attempt to make PostgreSQL and Redis a distributed transaction.

## 9. Future extensibility

The generic delivery model allows a future outbound mode:

```text
Application → Relay → Customer
```

without changing the fundamental delivery engine.

This is future scope, not MVP scope.
