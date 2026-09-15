# Relay — SLI/SLO Framework

These are target definitions, not measured claims.

## Ingest availability

SLI:
`successful ingest responses / eligible ingest requests`

Exclude client errors caused by invalid signatures or payload limits from
server availability calculations.

## Ingest durability

SLI:
`acknowledged events later found durably persisted`

Target:
100% in correctness/chaos tests.

## Delivery success

SLI:
`deliveries eventually succeeded / retryable deliveries`

Report separately from permanent 4xx failures.

## Scheduler freshness

SLI:
difference between intended `next_attempt_at` and actual worker execution.

Track p50/p95/p99.

## Destination isolation

SLI:
healthy-destination latency while an unrelated destination is deliberately
slow/unhealthy.

Mechanism implemented (ADR-005, ADR-009): per-destination distributed
concurrency limits, rate limiting, and circuit-breaker coordination — see
docs/04-DELIVERY-ENGINE.md "Destination admission". Proven directly by
`apps/worker/src/execution/destination-isolation.integration.test.ts`,
which runs a hung destination alongside a healthy one and asserts the
healthy one's latency is unaffected — a measured test result, not yet a
tracked production SLO/benchmark (docs/10-BENCHMARKS.md "Important rule").

## Dashboard query latency

Measure p50/p95/p99 for:
- recent events;
- filtered events;
- delivery details;
- attempt history.

Benchmark at 1M and 10M attempt scale.

## WebSocket health

Track:
- active connections;
- notification latency;
- reconnects;
- coalescing/dropped notification rate.

## Important rule

Do not convert target SLOs into README claims until benchmark/test evidence exists.
