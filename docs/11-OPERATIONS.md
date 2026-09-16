# Relay — Operations Runbook

## Startup dependencies

Core infrastructure:
- PostgreSQL;
- Redis.

API:
- database configuration;
- authentication configuration;
- encryption key where secrets require it.
- `TRUST_PROXY` — only enable behind a deployment's own trusted reverse
  proxy; governs whether `request.ip` (used for authentication rate
  limiting, ADR-011) trusts `X-Forwarded-For`. Left `false`, a directly
  internet-facing instance never trusts a client-supplied header for its
  rate-limit identity.
- `AUTH_RATE_LIMIT_PER_SECOND` / `AUTH_RATE_LIMIT_BURST_MULTIPLIER` /
  `AUTH_RATE_LIMIT_BUCKET_TTL_SECONDS` — authentication rate-limit
  tuning (ADR-011); conservative defaults ship out of the box.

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

### Compromised or leaked management API key

1. `POST /api/v1/api-keys/:id/revoke` immediately — takes effect on the
   very next request with that key (no caching/staleness window,
   ADR-011).
2. If the key is still needed for legitimate use, `POST
   /api/v1/api-keys/:id/rotate` first to mint a replacement, migrate
   callers, then revoke the old key once migration is confirmed (rotation
   does not auto-revoke — see ADR-011 "Rotation semantics").
3. Any other key on the same project could have minted additional keys
   before the compromise was noticed — review `GET /api/v1/api-keys` for
   unexpected entries. There is no role separation (ADR-011), so a
   compromised key is a project-wide credential-management concern, not
   contained to itself.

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

`GET /api/v1/deliveries/:id`, `.../attempts`, and `.../payload`
(docs/05-API.md) are the primary tools for this — no direct database
access needed for routine inspection.

## Recovering dead deliveries

`GET /api/v1/dlq` lists deliveries an operator needs to act on
(docs/04-DELIVERY-ENGINE.md "Dead letter queue"). `POST
/api/v1/deliveries/:id/replay` creates a new delivery to retry it
(docs/04-DELIVERY-ENGINE.md "Replay") — always send a stable
`Idempotency-Key` per logical replay action (e.g. derived from the
delivery ID and an operator-initiated timestamp/reason) so a retried or
double-submitted replay request never creates duplicate deliveries.

## Data safety

Never manually delete event/delivery rows to "unstick" work without understanding
replay/history consequences. Prefer state transitions and documented repair
commands once those are implemented.
