# Relay — API Contract

## Conventions

Base management path:

`/api/v1`

JSON uses camelCase at the HTTP boundary.

Errors use:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Safe human-readable message",
    "requestId": "req_01..."
  }
}
```

Never expose SQL errors, stack traces, credentials, or internal topology.

## Ingestion

### POST /in/:sourceId

Request:
- arbitrary HTTP method is not required for MVP; POST is canonical;
- raw body;
- provider headers.

Success (`201`, per "HTTP status guidance" — a new event was created):

```json
{
  "id": "01J...",
  "duplicate": false
}
```

Duplicate (`200`, per "HTTP status guidance" — a successful action, but no
resource was created):

```json
{
  "id": "01J...",
  "duplicate": true
}
```

The response is emitted only after the durable transaction commits.

## Sources

Implemented (ADR-015). Every route requires authentication and is scoped
to the caller's authenticated project — a source belonging to a
different project is indistinguishable from a nonexistent one (uniform
`404`).

- `POST /api/v1/sources` — `name` (required), `provider` (required —
  see "Supported providers" below), `signingSecret` (optional plaintext;
  encrypted at rest before persistence, never stored or returned as
  plaintext), `expiresAt` (optional ISO 8601). Returns `201` with
  metadata only — the plaintext secret and its ciphertext are never
  included in any response, on this or any other route below.
- `GET /api/v1/sources` — keyset-paginated (ADR-008), `?limit` (max 100,
  default 20), `?cursor`.
- `GET /api/v1/sources/:id` — `404` if nonexistent or belongs to another
  project.
- `PATCH /api/v1/sources/:id` — partial update: `name`, `provider` (see
  "Supported providers" below), `signingSecret` (re-encrypts and
  replaces the stored secret), `expiresAt` (send `null` explicitly to
  clear it). Request body must contain at least one field.
- `DELETE /api/v1/sources/:id` — **soft delete**: sets `expiresAt = now`
  rather than removing the row (every FK referencing `sources.id` is `ON
  DELETE RESTRICT`, so a real delete would fail once the source has ever
  received an event — see ADR-015). The source immediately fails
  `isSourceExpired`'s check, the same one ingestion already applies.
  Existing event/delivery/attempt history referencing the source is
  untouched. Returns `200` with the now-expired resource.

Response shape (create/get/patch/delete): `{id, name, provider, createdAt,
expiresAt}`. List: `{sources: [...], nextCursor}`.

**Supported providers**: `provider` is validated on create and update
against `@relay/verify`'s implemented set. Today that set is exactly
`["generic"]` (raw-body HMAC-SHA256, ADR-006) — named-provider schemes
(Stripe, GitHub, Shopify, Twilio, Clerk, etc.) are not implemented yet.
Submitting any other value returns `400 VALIDATION_ERROR` at creation/
update time, rather than being accepted and only failing every
subsequent webhook at ingest time.

## Destinations

Implemented (ADR-015). Same authentication/project-scoping/uniform-404
rules as Sources above.

- `POST /api/v1/destinations` — `name` (required), `type` (optional,
  defaults to `"http"`), `url` (required — validated as well-formed
  `http://`/`https://` with no embedded credentials and no fragment; see
  "URL validation" below), `sourceId` (optional; if provided, must belong
  to the same project or the request is rejected), `signingSecret`
  (required plaintext, encrypted at rest, never returned),
  `maxConcurrency`/`rateLimitRps`/`retryPolicy` (all optional, schema
  defaults apply). Returns `201` with metadata only.
- `GET /api/v1/destinations` — keyset-paginated, `?limit` (max 100,
  default 20), `?cursor`, optional `?sourceId` filter.
- `GET /api/v1/destinations/:id` — `404` if nonexistent or belongs to
  another project.
- `PATCH /api/v1/destinations/:id` — partial update: `name`, `url`
  (same validation as create), `maxConcurrency`, `rateLimitRps` (send
  `null` to clear), `retryPolicy`, `sourceId` (send `null` to unscope
  back to "any source in the project"), `disabledAt` (send `null` to
  re-enable a soft-deleted destination). Request body must contain at
  least one field. Reassigning `sourceId` to a source belonging to a
  different project is rejected with `422 SOURCE_NOT_FOUND` — never
  silently applied, never revealing whether that ID exists elsewhere.
- `DELETE /api/v1/destinations/:id` — **soft delete**: sets `disabledAt =
  now` rather than removing the row (every FK referencing
  `destinations.id` is `ON DELETE RESTRICT` — see ADR-015). The
  destination is immediately excluded from new-delivery routing (the
  same `disabled_at IS NULL` check the routing/admission layer already
  applies) — existing delivery/attempt history is untouched, and a
  destination's `maxConcurrency`/`rateLimitRps` changes from `PATCH` take
  effect on the very next delivery attempt with no additional
  propagation delay (the worker loads this row fresh from PostgreSQL per
  attempt; see ADR-015). Returns `200` with the now-disabled resource.

### URL validation

Well-formed `http://`/`https://` URLs only; no embedded credentials
(`user:pass@`); no fragment. **This is well-formedness validation only —
it does not block loopback/private-network/cloud-metadata addresses.**
The self-hosted MVP treats the operator holding a management API
credential as trusted to configure legitimate destination URLs
(docs/06-SECURITY.md "SSRF"); a hosted/multi-tenant deployment must add
the full SSRF policy separately (see ADR-015).

Response shape (create/get/patch/delete): `{id, name, type, url,
sourceId, maxConcurrency, rateLimitRps, retryPolicy, circuitState,
disabledAt, createdAt}`. List: `{destinations: [...], nextCursor}`.

## Events

Implemented (read-only inspection). Every route requires authentication
and is scoped to the caller's authenticated project — an event belonging
to a different project is indistinguishable from a nonexistent one
(uniform `404`). Closes a real inspectability gap: an event ingested for
a source with no currently-configured destinations gets zero delivery
rows (a source can exist with no destinations, or every matching
destination can be disabled) — until this endpoint existed, such an
event's payload was unreachable through any API, since
`GET /api/v1/deliveries/:id/payload` is keyed by a delivery ID that
simply doesn't exist for it.

- `GET /api/v1/events` — keyset-paginated (ADR-008), `?limit` (max 100,
  default 20), `?cursor`. Filters: `?sourceId`, `?dedupKey`,
  `?receivedAfter`/`?receivedBefore` (ISO 8601), `?destinationId`,
  `?deliveryStatus` (one of `pending`/`in_flight`/`succeeded`/`failed`/
  `dead`/`paused`).

  **`destinationId` and `deliveryStatus` are delivery-based filters, not
  properties of the event itself.** An event has no single status of its
  own — it can fan out to many destinations via `deliveries`, each with
  an independent status. `?destinationId=X` means *"this event has at
  least one delivery to destination X"*; `?deliveryStatus=failed` means
  *"this event has at least one delivery in status `failed`"*. When both
  are given together, they must be satisfied by the **same** delivery —
  `?destinationId=X&deliveryStatus=failed` does **not** match an event
  whose delivery to X succeeded and whose delivery to a *different*
  destination failed; it only matches when the delivery to X itself is
  `failed`.

  Response: `{events: [...], nextCursor}`. Each entry is a summary only —
  `{id, sourceId, receivedAt, method, contentType, bodySize,
  signatureValid, dedupKey}` — never `headers`, `body`, or `deliveries`.

- `GET /api/v1/events/:id` — full event metadata plus a bounded summary
  of every delivery this event fanned out to (never the full attempt
  history — fetch that via `GET /api/v1/deliveries/:id/attempts` — and
  never the raw payload — fetch that via the endpoint below). An event
  with zero deliveries returns `deliveries: []`, not a `404` — the event
  itself still exists and is still fully inspectable.

  Response: `{id, sourceId, receivedAt, method, contentType, bodySize,
  signatureValid, dedupKey, headers, parsed, deliveries: [{deliveryId,
  destinationId, destinationName, status, attemptCount}, ...]}`.
  `headers` is redacted using the same `redactSensitiveHeaders` utility
  every other inspection endpoint uses — never a second redaction
  implementation. `parsed` reflects the stored column exactly; the
  current ingestion implementation always persists it as `null` (no
  parsing functionality exists yet), and this endpoint does not add any.

- `GET /api/v1/events/:id/payload` — the exact original raw bytes
  (`events.body`) with the original content type, never re-serialized —
  identical contract to `GET /api/v1/deliveries/:id/payload`, but queries
  `events` directly rather than joining through a delivery, so it works
  for **any** event regardless of how many deliveries (including zero)
  it has.

## Pagination

Use opaque cursors.

A cursor represents the last sort tuple, for example:
`(receivedAt, id)`.

The server uses keyset predicates rather than OFFSET.

## Deliveries

- `GET /api/v1/deliveries` — Implemented (ADR-014, added for the
  operator dashboard's Deliveries page — the API previously had no way
  to browse deliveries across every status, only single-delivery
  lookup and the DLQ's dead-only list). Keyset-paginated on
  `(createdAt, id)` DESC (newest first), same opaque-cursor convention
  as `GET /api/v1/dlq`, and built on the exact same underlying query
  (`listDeliveriesForProject`) with an optional `status` filter in
  place of a hardcoded `dead`. `?limit` (max 100, default 20),
  `?cursor`, `?status` (one of `pending`/`in_flight`/`succeeded`/
  `failed`/`dead`/`paused`), `?destinationId`, `?sourceId`,
  `?createdAfter`/`?createdBefore` (ISO 8601). Each entry is the same
  delivery-summary shape as a DLQ entry (includes the most recent
  attempt, never the full attempt history or payload — fetch those via
  the endpoints below).
- `GET /api/v1/deliveries/:id` — Implemented. Delivery + event metadata
  (headers redacted) + destination metadata (never the signing secret).
- `GET /api/v1/deliveries/:id/attempts` — Implemented. Keyset-paginated,
  `attemptNumber DESC` (most recent first), on the existing
  `attempts_delivery_attempt_number_unique` index — `?limit` (max 100,
  default 20) and `?cursor` (opaque, from a prior response's
  `nextCursor`). Response bodies respect the existing bounded/truncated
  semantics (`responseBodyTruncated`); sensitive response headers are
  redacted the same as inbound event headers.
- `GET /api/v1/deliveries/:id/payload` — Implemented. The exact original
  raw bytes (`events.body`) with the original content type, never
  re-serialized/re-parsed.

## DLQ

- `GET /api/v1/dlq` — Implemented. A logical view over
  `deliveries.status = 'dead'`, not a second physical queue
  (docs/04-DELIVERY-ENGINE.md "Dead letter queue"). Keyset-paginated on
  `(createdAt, id)` DESC (newest first) via `?limit`/`?cursor`, same
  opaque-cursor convention as elsewhere. Filters: `?destinationId`,
  `?sourceId`, `?createdAfter`, `?createdBefore` (ISO 8601). Each entry
  includes the delivery/event/destination summary and its most recent
  attempt — never the full attempt history or raw payload (fetch those
  via the delivery endpoints above).

## Replay

- `POST /api/v1/deliveries/:id/replay` — Implemented. See
  docs/04-DELIVERY-ENGINE.md "Replay" for full semantics (eligibility,
  idempotency, replay-of-replay lineage, Redis failure behavior).

  Require `Idempotency-Key` for this request — missing it is a `400`
  (`IDEMPOTENCY_KEY_REQUIRED`). Replay creates a new delivery; the
  original remains immutable history.

  Response (`201` if newly created, `200` if an idempotent repeat of an
  already-replayed request):

  ```json
  {
    "originalDeliveryId": "...",
    "replayDeliveryId": "...",
    "status": "pending",
    "idempotent": false
  }
  ```

  This means only that a new delivery was created and scheduled — never
  that the HTTP delivery itself succeeded, which happens asynchronously
  through the normal pipeline. An ineligible original status (anything
  but `failed`/`dead`) returns `409` (`REPLAY_NOT_ELIGIBLE`); a
  nonexistent or cross-project delivery returns `404` either way (no
  existence leak).

- `POST /api/v1/events/:id/replay` — Not yet implemented. A distinct,
  broader concept (replaying every delivery for an event) than this PR's
  scope; left for a future PR.

## Authentication

Management endpoints use bearer API credentials (ADR-010): `Authorization:
Bearer <key>`, checked against a hashed `api_keys` table, deriving the
authenticated project server-side. A missing/invalid/revoked/expired key
all return the identical `401 UNAUTHENTICATED` — never distinguishable
from each other. Authentication attempts are also rate limited
(ADR-011); an exhausted bucket returns `429 RATE_LIMITED` with a
`Retry-After` header (seconds).

Every management query is scoped to the authenticated project. A resource
belonging to a different project returns the same `404` as a nonexistent
one — existence is never leaked across projects. This applies to API-key
management itself: one project's keys are never visible or operable from
another project's key.

Ingestion uses the source credential plus provider verification when configured.

## API keys (ADR-011)

Key format: `relay_<prefix>_<secret>` — `prefix` is a non-secret 12-char
public identifier (safe to log/display); `secret` is 256 bits of
`node:crypto` CSPRNG output. Only `sha256(rawKey)` is ever stored; the
plaintext key is returned exactly once, in the response of `create` or
`rotate`, and can never be recovered or redisplayed afterward.

Any authenticated key can manage any key belonging to its own project
(including itself) — there is no role/admin separation (see ADR-011 for
why this is a deliberate, documented limitation rather than an
oversight). Self-revocation is allowed.

- `POST /api/v1/api-keys` — Body: `{ "name": "...", "expiresAt"?:
  "<ISO-8601>" }`. The authenticated project is always derived from the
  bearer key — a `projectId` in the body, if present, is ignored.
  Returns `201`:
  ```json
  {
    "id": "...",
    "name": "...",
    "key": "relay_...",
    "keyPrefix": "...",
    "expiresAt": null,
    "createdAt": "2026-01-01T00:00:00Z"
  }
  ```
  `key` is the plaintext credential — the only time it is ever returned.

- `GET /api/v1/api-keys?limit=&cursor=` — Metadata only (`id`, `name`,
  `keyPrefix`, `createdAt`, `expiresAt`, `revokedAt`, `lastUsedAt`,
  `rotatedTo`, `status`), keyset-paginated (ADR-008), never `keyHash` or
  a plaintext key. `status` is one of `active` / `revoked` / `expired`,
  derived server-side from `revokedAt`/`expiresAt` at response time.

- `POST /api/v1/api-keys/:id/revoke` — Idempotent: revoking an
  already-revoked key returns `200` again with the original
  `revokedAt`, not an error. `expires_at <= now` and `revoked_at IS NOT
  NULL` are both enforced at the authentication query, so revocation
  takes effect on the very next request with that key — no caching or
  staleness window. Cross-project or nonexistent key IDs both return
  `404`.

- `POST /api/v1/api-keys/:id/rotate` — Creates a new key for the same
  project and returns it (`201`, same shape as create). **The old key is
  not revoked** — this is a grace-period rotation, not an atomic
  cutover, so in-flight callers using the old key keep working until an
  operator separately revokes it. The old key's metadata (`GET
  /api/v1/api-keys`) shows `rotatedTo` pointing at the new key's id as a
  signal to do so.

## WebSocket (ADR-012)

`GET /api/v1/events/stream`

Live, best-effort delivery lifecycle notifications for the authenticated
project. **Never a durable source of truth** — the REST endpoints above
remain authoritative. Events may be missed (disconnect, Redis
unavailable, a slow consumer, an API restart); there is no
replay-on-reconnect. The documented recovery pattern:

```text
connect -> receive live events
   |
disconnect
   |
reconnect -> fetch current state via REST -> resume the live stream
```

### Authentication

Authenticates with the same management API key as every other endpoint
(ADR-010/011) — never a separate mechanism. Two paths:

- `Authorization: Bearer <key>` header at the upgrade request (any
  client that can set arbitrary headers). Validated before the
  connection upgrades: an invalid/revoked/expired/unknown key or an
  exhausted rate-limit bucket gets a real HTTP `401`/`429`, and the
  socket never upgrades.
- No header — for a native browser `WebSocket`, which cannot set one.
  The connection upgrades, then has a bounded window
  (`WS_AUTH_TIMEOUT_MS`, default 5s) to send exactly one message:
  ```json
  { "type": "auth", "token": "relay_<prefix>_<secret>" }
  ```
  before being authenticated through the identical mechanism. No auth
  message, an invalid one, or a malformed one all close the connection
  with code `4401`; a rate-limited attempt closes with `4429`.

There is **no query-parameter credential** — a raw API key is never put
in a URL, which would otherwise risk being recorded in access logs,
proxy logs, or browser history.

The authenticated project is derived from the key exactly as for every
REST endpoint; there is no client-supplied project selector (a
`projectId` query parameter, for example, is not read).

### Connection limits and rejection

`WS_MAX_TOTAL_CONNECTIONS` and `WS_MAX_CONNECTIONS_PER_PROJECT` (env,
defaults 500 / 50) bound resource usage. An over-limit connection is
rejected with HTTP `503` (header path, before upgrading) or WebSocket
close code `4503` (first-message path, after upgrading).

### Heartbeat

The server pings every open connection every `WS_HEARTBEAT_INTERVAL_MS`
(default 30s). A connection that hasn't ponged since the previous ping
is terminated the next time this fires — worst-case detection is close
to 2x the interval, never unbounded.

### Backpressure

Each connection's `bufferedAmount` (bytes not yet flushed to the OS
socket) is checked before every send. A connection over
`WS_MAX_BUFFERED_BYTES` (default 1 MiB) is treated as a slow consumer:
that one event is dropped and the connection is disconnected — every
other connection's delivery is unaffected. The server never blocks
waiting for a slow socket to drain.

### Event schema

A stable, versioned envelope:

```json
{
  "version": 1,
  "type": "delivery.succeeded",
  "timestamp": "2026-01-01T00:00:00.000Z",
  "data": {
    "id": "...",
    "eventId": "...",
    "sourceId": "...",
    "destinationId": "...",
    "status": "succeeded",
    "attemptCount": 1
  }
}
```

`type` is one of: `delivery.pending`, `delivery.in_flight`,
`delivery.succeeded`, `delivery.failed`, `delivery.dead`,
`delivery.replayed`. One `data` shape across every type —
`delivery.replayed` additionally includes `replayedFrom` (the original
delivery's ID):

```json
{
  "type": "delivery.replayed",
  "data": {
    "id": "del_new",
    "eventId": "...",
    "sourceId": "...",
    "destinationId": "...",
    "status": "pending",
    "attemptCount": 0,
    "replayedFrom": "del_original"
  }
}
```

`sourceId` (ADR-013) identifies which inbound source the underlying
webhook event was ingested from — added specifically so a client can
filter a project-scoped stream down to one source (`packages/cli`'s
`relay listen <source-id>`) without a second, source-scoped endpoint.

Payload details (headers, response bodies, the raw webhook payload) are
never included — fetch those through the authenticated REST API
(`GET /api/v1/deliveries/:id`, `.../attempts`, `.../payload`) when
needed. No signing secrets, API keys, Authorization headers, or cookies
are ever present in an event.

### Subscriptions

A connection receives every event for its authenticated project — there
is no per-destination, per-source, or per-event-type filter. A future
dashboard can filter client-side; this avoids a second authorization
surface.

## CLI (`relay listen`) (ADR-013)

`packages/cli`'s primary workflow:

```bash
relay listen <source-id> \
  --forward-to http://localhost:3000/webhook \
  --api-key relay_xxx \
  --relay-url http://localhost:8080
```

Connects to `GET /api/v1/events/stream` with the header auth path above,
filters to `delivery.pending`/`delivery.replayed` events whose
`data.sourceId` matches `<source-id>`, and forwards the original webhook
payload (fetched via `GET /api/v1/deliveries/:id` +
`.../payload`, never parsed/re-serialized) to `--forward-to`. A local
forwarding failure is logged and never reported back to Relay — see
README "Failure semantics" for the full contract, and ADR-013 for the
design (including why `relay listen` requires the source to already have
at least one destination configured).

## Operations

- `GET /healthz` — process liveness.
- `GET /readyz` — readiness for the relevant runtime.
- `GET /metrics` — Prometheus exposition.

## HTTP status guidance

- `200` successful read/update/action;
- `201` resource created;
- `202` only when an operation is explicitly asynchronous and not being
  represented as a durable synchronous commit;
- `400` malformed request;
- `401` unauthenticated;
- `403` unauthorized;
- `404` resource absent;
- `409` conflict/idempotency mismatch;
- `413` payload too large;
- `422` semantic validation failure;
- `429` rate limited;
- `500` unexpected server failure.
