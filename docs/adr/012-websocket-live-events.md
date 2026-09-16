# ADR 012 — WebSocket Live Delivery Events

## Status
Accepted

## Context
docs/00-SYSTEM-OVERVIEW.md's component map and docs/05-API.md both name a
WebSocket stream (`WS /api/stream`, a placeholder path/example only) as
part of the management surface, but nothing implemented it. Operators
watching the REST inspection API (`GET /api/v1/deliveries/:id` etc.,
ADR-010/011) have no way to see delivery state changes as they happen
without polling. This PR adds an authenticated, project-scoped,
real-time notification channel for delivery lifecycle events.

The load-bearing constraint, stated directly in the task and consistent
with this codebase's existing Redis posture (ADR-002, ADR-009): **the
WebSocket layer must never be able to affect delivery correctness**.
Ingestion, delivery execution, retries, DLQ, and replay must all continue
working identically whether or not any WebSocket client, or even Redis
pub/sub itself, is available.

## Decision

### Endpoint and authentication
`GET /api/v1/events/stream` (docs/05-API.md), authenticated with the
exact same mechanism as every other management endpoint
(`authenticateApiKey`, ADR-010/011) — no separate credential check. Two
paths reach it:
- `Authorization: Bearer <key>` header at the upgrade request, validated
  in a `preValidation` hook **before** the connection upgrades — an
  invalid credential or exhausted rate-limit bucket gets a real HTTP
  `401`/`429`, and the upgrade never happens.
- No header (a native browser `WebSocket`, which cannot set one): the
  connection upgrades, then has a bounded window
  (`WS_AUTH_TIMEOUT_MS`) to send exactly one
  `{"type":"auth","token":"..."}` message, authenticated through the
  identical `authenticateApiKey` call. Failure or timeout closes the
  connection (`4401` unauthenticated, `4429` rate limited).

**No query-parameter credential exists at all.** The task explicitly
flagged the access-log/proxy-log/browser-history leakage risk of putting
a raw API key in a URL; rather than accepting that risk with a
documented caveat, this PR avoids it entirely — the header path covers
every non-browser client (CLI tools, service-to-service, most Node
WebSocket libraries), and the first-message path covers browsers.

### Project isolation
The authenticated project comes only from the validated credential,
exactly like every REST endpoint (docs/06-SECURITY.md "Authorization").
A connection is registered under that project and only that project;
there is no client-supplied project selector of any kind (a stray
`?projectId=` query parameter, tested explicitly, is simply never read).

### Event contract
A small, stable, versioned envelope (`packages/core/src/events/
delivery-events.ts`, pure domain types — no transport dependency):

```json
{ "version": 1, "type": "delivery.succeeded", "timestamp": "...",
  "data": { "id": "...", "eventId": "...", "destinationId": "...",
            "status": "succeeded", "attemptCount": 1 } }
```

Six types: `delivery.pending`, `delivery.in_flight`,
`delivery.succeeded`, `delivery.failed`, `delivery.dead`,
`delivery.replayed`. One `data` shape across all six (not one shape per
type) — `delivery.replayed` adds an optional `replayedFrom`. No internal
implementation detail (lease renewal, admission-rejection reason,
circuit-breaker transition) is ever a wire event.

### Redis pub/sub design
One global channel, `relay:events` (`packages/redis/src/keys.ts`), not
one channel per project. The published envelope carries `projectId`
alongside the domain event; every API instance's broadcaster subscribes
to the single channel and filters by `projectId` in-process before
fanning out to its own locally-tracked connections
(`apps/api/src/ws/connection-registry.ts`). This was chosen over
per-project channels (`relay:events:<projectId>`) because it keeps
subscription count at exactly one per API instance regardless of how
many projects or connections exist — no dynamic SUBSCRIBE/UNSUBSCRIBE
churn as connections come and go, and no way for a client to ever
influence which Redis channel name gets used (the channel name is a
constant, never derived from input).

The broadcaster's Redis connection is **dedicated** — never the same
`Redis` client instance used for scheduling mirrors, rate limiting, or
any other command (`packages/redis/src/event-subscriber.ts`'s doc
comment explains why: once a connection issues `SUBSCRIBE`, Redis's
protocol puts that connection into subscriber mode, where ordinary
commands are no longer accepted). `apps/api/src/index.ts` creates this
second connection explicitly; `AppDependencies.wsRedisSubscriber` is
optional specifically so the many existing tests that build an app but
never exercise the WebSocket stream don't need to provision one — when
omitted, the endpoint still authenticates and tracks connections, it
just never receives any events (an acceptable degradation, consistent
with best-effort semantics either way).

### Publication points — after commit, fire-and-forget
Every publish happens strictly after the corresponding PostgreSQL
transaction has already committed, never before:
- **Ingestion** (`apps/api/src/ingestion/route.ts`): `delivery.pending`
  per newly-created delivery, after `ingestEvent`'s transaction commits
  and the HTTP response is already being constructed. Fire-and-forget
  (`void`, never `await`ed) — ingestion's response latency/success must
  never depend on Redis (docs/02-ARCHITECTURE.md "Ingest path"), so this
  call cannot be allowed to add latency even in the awaited-but-caught
  sense.
- **The delivery executor** (`apps/worker/src/execution/
  delivery-executor.ts`) is the centralized publication boundary for the
  worker side: `delivery.in_flight` (right after loading execution
  context — the claim itself already committed in `claim-loop.ts` before
  `execute()` was ever invoked), `delivery.pending` (both a
  retryable-failure retry and an admission-rejection reschedule — both
  are genuine `in_flight -> pending` transitions), and
  `delivery.succeeded`/`failed`/`dead` (after `recordAttemptOutcome`
  commits AND `ownershipRetained` is true — never published for an
  attempt whose delivery-state UPDATE didn't actually apply). Every call
  is fire-and-forget, unlike this same file's `scheduleDeliveryFn` calls
  (which ARE awaited, because Redis scheduling landing before the
  function returns has real value to the pipeline). A WebSocket
  notification has no equivalent benefit, and during development an
  awaited publish against an unreachable Redis measurably added latency
  to delivery execution (an earlier version of this PR made this
  mistake and a Redis-unavailability test caught it) — exactly the
  coupling this architecture must never allow.
- **Replay** (`apps/api/src/deliveries/route.ts`): `delivery.replayed`
  after `replayDelivery`'s transaction commits, only for a genuinely new
  replay (not an idempotent repeat, which created nothing new to
  announce). The new delivery is never treated as a special execution
  path afterward — its own subsequent `in_flight`/`succeeded`/etc.
  events come from the same worker-side boundary as any other delivery.

### Redis failure and publish failure
If Redis (or just the pub/sub channel) is unavailable, every publish
attempt fails, is caught, logged, and metric-incremented
(`relay_websocket_publish_failures_total`) — never rethrown, never
retried, never affecting the caller's own outcome. The underlying
delivery/ingest/replay operation has already durably committed to
PostgreSQL by the time the publish is even attempted.

### Connection management
`WsConnectionRegistry` (`apps/api/src/ws/connection-registry.ts`) tracks
this process's own connections: heartbeat (server ping every
`WS_HEARTBEAT_INTERVAL_MS`; a connection that hasn't ponged since the
previous ping is terminated the next tick — worst case ~2x the
interval), backpressure (a connection whose `bufferedAmount` exceeds
`WS_MAX_BUFFERED_BYTES` is dropped and disconnected, never blocking the
broadcast loop for other connections), and connection limits
(`WS_MAX_TOTAL_CONNECTIONS`, `WS_MAX_CONNECTIONS_PER_PROJECT`, checked
synchronously at registration so no race window exists between check and
registration).

### Best-effort, not durable
No new database table, no event log, no replay-through-WebSocket. A
client that was disconnected, or whose API instance restarted, or that
raced a slow-consumer disconnect, simply misses events during that
window — this is by design (docs/05-API.md "WebSocket" "Failure
semantics"). The documented recovery pattern is: reconnect, then fetch
current state from the REST inspection API, then resume consuming the
live stream. This PR does not implement or imply any `since`/cursor
durable-replay capability.

## Rationale
Every mechanism reuses an established pattern: authentication
(ADR-010/011's `authenticateApiKey`, unchanged), the "publish after
commit, best-effort, never correctness-critical" shape already
established for `scheduleDelivery` mirroring (ADR-002), and Redis as
disposable coordination/notification state (ADR-002's "Redis is
disposable"). No new dependency was introduced beyond `@fastify/
websocket` (and its `ws` peer) — the actual WebSocket protocol
implementation Fastify's own ecosystem provides, not something this
codebase should reimplement (CLAUDE.md "Implementation discipline").

## Consequences
- A compromised or misbehaving API key can open up to
  `WS_MAX_CONNECTIONS_PER_PROJECT` connections for its project — bounded,
  not a new unbounded resource-exhaustion surface, and subject to the
  same authentication rate limiter as every other request.
- Multi-instance deployments require every API instance to reach the
  same Redis — already true for scheduling/rate-limiting, not a new
  infrastructure requirement.
- `packages/redis` now depends on `@relay/core` (for the `DeliveryEvent`
  domain type) — a new cross-package edge, but one that follows the
  existing `packages/verify -> @relay/core` and `packages/cli ->
  @relay/core` precedent: `@relay/core` is meant to be depended on by
  other packages as the pure domain layer.
- Lease-expiry recovery (the reaper, `apps/worker/src/reaper/`) does
  **not** publish a `delivery.pending` event when it recovers an expired
  lease back to pending. Doing so would require joining `destinations`
  for `project_id` inside the reaper's bulk, multi-row recovery query
  (`recoverExpiredLeases`, which currently returns only IDs) — widening a
  hot bulk-recovery query for a non-correctness-critical notification.
  This is a known, deliberate gap, not an oversight: the affected
  delivery is still fully correct and inspectable via REST; a connected
  client just doesn't get a live push for this specific transition. Left
  for a future PR if real demand emerges.
