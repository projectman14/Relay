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

- `GET /api/v1/deliveries/:id`
- `GET /api/v1/deliveries/:id/attempts`

## Replay

- `POST /api/v1/events/:id/replay`
- `POST /api/v1/deliveries/:id/replay`

Require `Idempotency-Key` for replay mutation requests.

Replay creates a new delivery. The original remains immutable history.

## Authentication

Management endpoints use bearer API credentials.

Ingestion uses the source credential plus provider verification when configured.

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
