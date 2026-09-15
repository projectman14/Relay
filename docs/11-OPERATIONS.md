# Relay — Operations Runbook

## Startup dependencies

Core infrastructure:
- PostgreSQL;
- Redis.

API:
- database configuration;
- authentication configuration;
- encryption key where secrets require it.

Worker:
- database;
- Redis;
- outbound network access.

## Graceful shutdown

API:
1. stop accepting new work;
2. finish active requests where practical;
3. close WebSocket connections;
4. close dependencies;
5. exit.

Worker:
1. stop claiming new candidates;
2. stop starting new HTTP executions;
3. finish safe in-flight work within bounded time;
4. rely on leases for anything that cannot finish;
5. close dependencies.

## Common incidents

### Redis unavailable

Expected:
- already persisted events remain safe;
- new durable ingestion should not depend on Redis;
- workers may temporarily stop scheduling;
- reconciliation should restore due pending work after Redis returns;
- destination admission (concurrency/rate-limit/circuit — docs/04-DELIVERY-ENGINE.md
  "Redis failure policy") fails closed: affected deliveries are rescheduled
  rather than executed unmetered, and no delivery's PostgreSQL state is
  put at risk.

### PostgreSQL unavailable

Expected:
- ingestion cannot safely acknowledge new events;
- management reads may fail;
- workers cannot authoritatively claim/update durable state.

### Destination outage

Expected:
- retries occur according to policy;
- circuit breaker can open — coordinated in Redis, mirrored best-effort
  into `destinations.circuit_state`/`circuit_opened_at` for inspection
  (docs/04-DELIVERY-ENGINE.md "Destination admission");
- destination concurrency/rate-limit budgets are exhausted independently
  per destination;
- unrelated destinations remain schedulable and unaffected.

### Worker crash

Expected:
- leases eventually expire;
- pending work is recovered;
- duplicate delivery is possible if the destination received the request before
  the crash.

## Debugging workflow

Start with:
1. requestId;
2. eventId;
3. deliveryId;
4. destinationId;
5. attempt history;
6. delivery state;
7. lease fields;
8. scheduler lag;
9. destination health/circuit state.

## Data safety

Never manually delete event/delivery rows to "unstick" work without understanding
replay/history consequences. Prefer state transitions and documented repair
commands once those are implemented.
