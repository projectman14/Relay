# ADR 013 — `relay listen`: CLI Local Webhook Forwarding

## Status
Accepted

## Context
Developers integrating with Relay need a fast local feedback loop:
receive a real provider webhook on their own machine while developing,
without configuring a public-facing destination or a tunneling tool
separately from Relay itself. `packages/cli` already existed as
scaffolding ("public API client and local forwarding UX" — CLAUDE.md)
but had no commands implemented.

The task's hard constraint: **the CLI must not become a second event-
delivery backend, and must not bypass Relay's delivery architecture.**
It consumes Relay's already-existing, already-authenticated WebSocket
event stream (ADR-012) and REST inspection API (docs/05-API.md) — the
exact same surface any other authenticated client uses — rather than
inventing a new ingestion path, a new auth mechanism, or a way for
Relay to treat the CLI as a registered destination.

## Decision

### Architecture
```
Webhook Provider -> Relay -> Durable DB -> WebSocket -> relay CLI -> localhost app
```
The CLI is a passive **observer** of the existing pipeline, not a
participant in it. It requires the source to already have at least one
destination configured (ordinary `POST /api/v1/destinations`) — the same
way any webhook reaches Relay's delivery engine at all — and mirrors the
resulting `delivery.pending`/`delivery.replayed` notifications to a local
HTTP server. See "Known limitation" below for exactly what this means in
practice.

### Extending the event envelope with `sourceId`
ADR-012's WebSocket stream is **project-scoped**, not source-scoped — a
connection receives every event for its authenticated project. The CLI's
entire purpose is "only this one source," so it must filter client-side,
which requires the source identity to be present on the event. The event
envelope (`packages/core/src/events/delivery-events.ts`) didn't carry
it.

This is the smallest change that closes the gap: `DeliveryEventData`
gains a required `sourceId` field, populated from data that was already
durable and already one join away at every existing publish point
(`events.sourceId` — docs/03-DATA-MODEL.md "events" has always had this
column):
- **Ingestion** (`apps/api/src/ingestion/route.ts`): the source ID is
  already the route's own path parameter (`request.params.sourceId`) —
  zero new queries.
- **The delivery executor** (`apps/worker/src/execution/
  delivery-executor.ts`): already loads the full event row
  (`context.event.sourceId`) as part of its existing execution context —
  zero new queries.
- **Replay** (`packages/db/src/queries/replay.ts`): the existing query
  already joins `events` for project-scoped authorization; this adds one
  column (`events.sourceId`) to that same join — zero new queries.

No new database column, no schema migration, no widened hot-path query —
every producer already had this value one hop away. The protocol version
stays `1`: nothing before this PR ever shipped a `DeliveryEventData`
without `sourceId` outside this same development session, so there is no
compatibility break to manage.

### Authentication — reused, not reinvented
The CLI authenticates its WebSocket connection with
`Authorization: Bearer <key>` at the upgrade request — ADR-012's header
path, unchanged. As a non-browser client it can always set this header,
so it never needs ADR-012's browser first-message fallback and never
touches a query-parameter credential (explicitly disallowed by ADR-012
for the same leakage reasons that apply here too). REST calls
(`GET /api/v1/deliveries/:id`, `.../payload`) use the identical bearer
key. No new credential type, no new validation logic.

### Forwarding contract
On a matching, not-yet-seen event, the CLI:
1. `GET /api/v1/deliveries/:id` for method/Content-Type/safe headers
   (already redacted server-side per docs/06-SECURITY.md).
2. `GET /api/v1/deliveries/:id/payload` for the exact original raw bytes
   (never parsed/re-serialized — this matters for webhook signature
   verification on the receiving end).
3. `POST`s those bytes, unmodified, to `--forward-to`, with a stripped
   header set (see `forwarder.ts`'s `UNSAFE_HEADER_NAMES`: credential
   headers Relay's own inspection API redacts to the literal string
   `[REDACTED]` — which must never be forwarded as if it were real —
   plus hop-by-hop/framing headers meaningless to replay to a different
   host/port) and three additive `X-Relay-Event-Id` /
   `X-Relay-Delivery-Id` / `X-Relay-Source-Id` headers, never overwriting
   an equivalent header the original webhook already defined.

Redirects are never followed (`redirect: 'manual'`, plus Node's `fetch`
returning the literal 3xx status rather than the browser-spec
`opaqueredirect` marker — verified directly against the CLI's own runtime
rather than assumed).

### Failure semantics — the CLI is not authoritative
A local forwarding failure (any non-2xx, a redirect, a timeout, a
network error) is logged and counted; it is never reported back to
Relay, never mutates delivery state, and never causes Relay's own retry
machinery to do anything differently. The delivery Relay's own worker
executed against its configured destination already succeeded, failed,
retried, or went to the DLQ entirely independently of whether the CLI's
local mirror succeeded.

### Duplicate semantics — explicitly best-effort
`dedup.ts`'s `EventDeduper` is in-memory, single-process, keyed by
webhook `eventId`, bounded by both a TTL (default 5 minutes) and a max
size (default 1000, oldest-evicted). It exists purely to avoid an
annoying double-`POST` to the developer's local server across a
reconnect that re-observes state it already acted on — it is explicitly
**not** exactly-once processing, resets on every CLI restart, and is
never backed by Redis/Postgres (ADR-012's own event stream is already
best-effort; adding durable state here would duplicate Relay's own
delivery tracking for a purely cosmetic local convenience).

### Reconnection — exponential backoff with a stability window
`ws-client.ts`'s `RelayEventStream` uses full-jitter exponential backoff,
capped, reset only after a connection holds open for a minimum
"stability" window (default 2s) — **not** reset the instant a connection
opens. This was a real bug caught during this PR's own test-writing: a
flapping server (accepts a connection, then immediately closes it) would
otherwise reset backoff to the base delay on every single cycle, defeating
the entire point of backing off. The fix (delay the reset behind a
stability timer) is covered by a dedicated regression test.

### `--forward-to` trust model — deliberately NOT the server-side SSRF policy
docs/06-SECURITY.md "SSRF" governs Relay's own outbound `destinations`
configuration in hosted/multi-tenant deployments, where a destination URL
may come from a less-trusted party. `--forward-to` is categorically
different: it is where a developer's own CLI, running on their own
machine, sends their own webhook traffic, to a process they themselves
started. Blocking localhost/private-network addresses here would break
the feature's entire reason to exist. `url-validation.ts` therefore
validates structure and obviously-unsafe forms (malformed URLs,
non-http(s) schemes, embedded credentials, fragments) but explicitly
allows loopback and private-network hosts — documented in
`url-validation.ts`'s own module comment and in README "Trust model" so
this is never mistaken for an oversight.

## Rationale
Every mechanism reuses something that already exists: WebSocket
authentication (ADR-012, unchanged), REST inspection endpoints (existing,
unchanged), the token-bucket-adjacent "small, testable, real-infra-tested
module" shape already established throughout this codebase. The only
genuine new concept — forwarding to a local HTTP server — is
deliberately kept dumb: no retries, no backoff on the forward itself
beyond a bounded timeout, no state written back to Relay.

## Consequences
- **Known limitation**: `relay listen <source-id>` only receives events
  for deliveries that actually exist, which requires at least one
  destination configured for that source. The CLI does not register
  itself as a destination and cannot receive webhooks for a source with
  zero configured destinations. This is a direct consequence of "do not
  bypass Relay's delivery architecture" — the alternative (Relay
  treating a live CLI session as an ephemeral destination) would be a
  second, parallel delivery mechanism, explicitly out of scope. A
  developer wanting to use `relay listen` as their *only* destination
  should configure one destination (any reachable placeholder URL is
  sufficient — the CLI never depends on that destination's own delivery
  outcome) purely so the event enters the pipeline at all.
- `DeliveryEventData.sourceId` is now required — every existing producer
  was updated in the same change, and the full workspace test suite
  (workers, API, packages/redis, packages/core) was re-run and passes.
- WebSocket events published while `relay listen` is not connected are
  never redelivered on reconnect (ADR-012's existing best-effort
  posture) — a developer who was offline when a webhook arrived must
  replay it (`POST /api/v1/deliveries/:id/replay`) or re-trigger it from
  the provider to see it locally.
