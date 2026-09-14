# Relay — Testing Strategy

## Test pyramid

```text
                 E2E / Chaos
                    /\
                   /  \
              Integration
                 /\
                /  \
               Unit
```

## Unit tests

`packages/core`:
- valid/invalid delivery transitions;
- response classification;
- retry schedule;
- jitter bounds;
- Retry-After clamping;
- circuit breaker transitions;
- cursor encoding.

No database or Redis required.

## Database integration tests

Use real PostgreSQL:
- ingest transaction;
- event + delivery atomicity;
- dedup unique constraint;
- conditional lease acquisition;
- replay idempotency;
- keyset pagination;
- state constraints.

## Redis integration tests

Use real Redis:
- sorted-set scheduling;
- Lua atomic candidate acquisition;
- concurrency budget;
- rate limiter;
- pub/sub.

## API integration tests

Run the actual Fastify application:
- valid webhook;
- invalid signature;
- oversized body;
- duplicate webhook;
- database failure;
- management auth;
- authorization boundaries;
- replay.

## E2E

Use:
- Relay;
- PostgreSQL;
- Redis;
- fake provider;
- fake HTTP destination.

Golden path:

```text
provider → ingest → DB → scheduler → worker → destination → attempt → success
```

## Chaos scenarios

### Worker crash
Kill worker after lease acquisition. Verify recovery after lease expiry.

### Redis outage
Commit an event, make Redis unavailable, restore Redis, run reconciliation,
verify delivery.

### Destination timeout
Verify timeout is bounded and retry occurs.

### Destination succeeds then worker dies
Verify duplicate delivery can occur and is represented consistently with
at-least-once semantics.

### Destination isolation
Make one destination hang and verify a healthy destination retains acceptable
latency.

## Invariant assertions

The test suite should directly assert:

1. ACKed event ⇒ event exists.
2. Event exists ⇒ intended deliveries exist.
3. Due pending delivery ⇒ eventually schedulable.
4. Expired lease ⇒ recoverable.
5. Dead delivery ⇒ no automatic retry.
6. Successful delivery ⇒ completedAt exists.
7. Same source + dedup key ⇒ one event.
8. Redis loss ⇒ no durable event loss.
9. One destination cannot consume all global worker capacity.

## Test philosophy

Coverage percentage is not a substitute for correctness testing. A small number
of high-value failure tests is more important than maximizing line coverage.
