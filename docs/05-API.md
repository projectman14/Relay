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

- `GET /api/v1/sources`
- `POST /api/v1/sources`
- `GET /api/v1/sources/:id`
- `PATCH /api/v1/sources/:id`
- `DELETE /api/v1/sources/:id`

Creation should not repeatedly return plaintext secrets.

## Destinations

- `GET /api/v1/destinations`
- `POST /api/v1/destinations`
- `GET /api/v1/destinations/:id`
- `PATCH /api/v1/destinations/:id`
- `DELETE /api/v1/destinations/:id`

Destination creation must validate URL policy before persistence in hosted mode.

## Events

- `GET /api/v1/events`
- `GET /api/v1/events/:id`

Initial filters:
- source;
- destination;
- delivery status;
- dedup key;
- received time range.

(Filtering by a single event ID is covered by `GET /api/v1/events/:id`, not
a list filter.)

## Pagination

Use opaque cursors.

A cursor represents the last sort tuple, for example:
`(receivedAt, id)`.

The server uses keyset predicates rather than OFFSET.

## Deliveries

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

## WebSocket

`WS /api/stream`

Events are notifications, not a durable source of truth. Clients must be able
to refresh from REST after reconnect.

Example:

```json
{
  "type": "delivery.updated",
  "timestamp": "2026-01-01T00:00:00Z",
  "data": {
    "deliveryId": "del_01...",
    "status": "succeeded"
  }
}
```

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
