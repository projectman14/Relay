# Relay — Product Requirements Document

## 1. Problem

Webhook providers are external systems. Their requests can be duplicated,
delayed, retried, malformed, or delivered while a customer's endpoint is
temporarily unavailable.

A normal application endpoint often has limited ability to answer:
- Did the provider reach us?
- Was the signature valid?
- Did we persist the event?
- Did delivery fail?
- How many attempts happened?
- What did the destination return?
- Can we safely replay it?

Relay provides a durable and inspectable boundary.

## 2. Target users

Primary:
- solo developers;
- small engineering teams;
- developers integrating webhook-producing SaaS products;
- local-development users who need to forward provider webhooks to localhost.

Representative providers include Stripe, GitHub, Shopify, Twilio, and Clerk.

## 3. Primary journeys

### Local debugging

```text
Provider
  ↓
Relay public endpoint
  ↓
relay forward --to localhost:3000
  ↓
Developer application
```

The developer can inspect the event and replay it while debugging.

### Production protection

```text
Provider → Relay → Application
```

Relay verifies, persists, retries, and records delivery attempts.

### Investigation

A developer searches the event stream, opens an event, examines destinations
and attempts, and replays a selected delivery.

## 4. MVP scope

- inbound webhook endpoint;
- raw-body preservation;
- source configuration;
- provider signature verification abstraction;
- deduplication;
- PostgreSQL event/delivery persistence;
- Redis scheduling;
- delivery workers;
- retries and backoff/jitter;
- Retry-After handling;
- dead deliveries;
- worker leases and recovery;
- per-destination concurrency/rate limits;
- circuit breaker;
- event/delivery/attempt inspection;
- cursor pagination;
- replay;
- management API keys;
- WebSocket stream;
- local forwarding CLI;
- Docker Compose;
- metrics and health endpoints.

## 5. Explicit non-goals

Do not add these merely because they are attractive:
- managed SaaS/billing;
- Kubernetes operator;
- browser extension;
- desktop application;
- multiple SDKs;
- plugin system;
- complex routing/transform DSL;
- outbound fan-out mode in the initial release.

## 6. Product principles

1. Reliability before features.
2. Inspectability is a first-class feature.
3. Durable state must not depend on an in-memory process.
4. Failure behavior must be explicit.
5. Security boundaries must be visible to operators.
6. Performance claims must be measured.

## 7. Success criteria

The initial release should be able to demonstrate:
- no acknowledged event disappears because Redis failed;
- duplicate provider deliveries do not create duplicate events when a canonical
  provider event ID exists;
- worker crashes are recoverable;
- retryable destination failures are retried;
- unhealthy destinations cannot consume all worker capacity;
- operators can inspect attempts and replay deliveries;
- benchmark and chaos results are reproducible.
