# Relay — Benchmark Plan

## Environment

Every benchmark report must record:
- CPU;
- memory;
- OS;
- Node version;
- PostgreSQL version;
- Redis version;
- Relay commit;
- dataset size;
- worker count;
- destination configuration.

## Ingest benchmark

Run multiple levels of concurrent requests.

Measure:
- throughput;
- p50/p95/p99 latency;
- error rate;
- PostgreSQL transaction latency;
- event-loop lag.

## Delivery benchmark

Measure:
- deliveries/sec;
- scheduler lag;
- worker utilization;
- retry throughput.

## Isolation benchmark

Destination A:
- deliberate long/hanging response.

Destination B:
- fast response.

Measure B latency while A is saturated.

## History benchmark

Populate approximately:
- 1M attempts;
- 10M attempts.

Measure keyset queries for:
- latest events;
- failed deliveries;
- destination history;
- attempt history.

## WebSocket benchmark

Vary:
- number of clients;
- events/sec;
- batching/coalescing window.

Measure:
- broadcast latency;
- server CPU;
- memory;
- reconnect behavior.

## Chaos benchmark

Report:
- events sent;
- events acknowledged;
- events persisted;
- deliveries created;
- deliveries recovered;
- successful destination executions;
- duplicate destination executions;
- recovery duration.

Never fabricate benchmark numbers.
