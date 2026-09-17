# Relay — Data Model Specification

## Entity relationship

```mermaid
erDiagram
    PROJECT ||--o{ SOURCE : owns
    PROJECT ||--o{ DESTINATION : owns
    SOURCE ||--o{ EVENT : receives
    EVENT ||--o{ DELIVERY : creates
    DESTINATION ||--o{ DELIVERY : receives
    DELIVERY ||--o{ ATTEMPT : records
    DELIVERY ||--o| DELIVERY : replays
```

## projects

Ownership boundary.

Suggested fields:
- `id`
- `name`
- `created_at`

## sources

Inbound provider endpoint/configuration.

Fields:
- `id`
- `project_id`
- `name`
- `provider`
- `signing_secret_ciphertext`
- `created_at`
- `expires_at`

Source IDs must be high entropy and treated as credentials.

## destinations

HTTP delivery configuration.

Fields:
- `id`
- `project_id`
- `source_id`
- `name`
- `type`
- `url`
- `signing_secret_ciphertext`
- `max_concurrency`
- `rate_limit_rps`
- `retry_policy`
- `circuit_state`
- `circuit_opened_at`
- `disabled_at`
- `created_at`

`source_id` is nullable. Ownership of a destination follows `project_id`
(see the ERD above — `PROJECT ||--o{ DESTINATION : owns`, with no
SOURCE-DESTINATION edge); `source_id` is an optional routing/scoping field,
not an ownership relationship. A destination without a `source_id` can
receive deliveries from any source in the project.

## events

Immutable provider input.

Fields:
- `id` — sortable ULID
- `project_id`
- `source_id`
- `received_at`
- `method`
- `headers`
- `body`
- `body_size`
- `content_type`
- `signature_valid`
- `dedup_key`
- `parsed`

`body` is raw bytes (`BYTEA` in PostgreSQL). `parsed` is optional and derived.

## deliveries

One event-to-destination lifecycle.

Fields:
- `id`
- `event_id`
- `destination_id`
- `status`
- `attempt_count`
- `next_attempt_at`
- `lease_expires_at`
- `lease_owner`
- `created_at`
- `completed_at`
- `replayed_from`

Statuses:
- `pending`
- `in_flight`
- `succeeded`
- `failed`
- `dead`
- `paused`

## attempts

One outbound HTTP execution.

Fields:
- `id`
- `delivery_id`
- `attempt_number`
- `started_at`
- `duration_ms`
- `status_code`
- `response_headers`
- `response_body`
- `response_body_truncated`
- `error`

Attempts should be designed for time partitioning.

## Constraints

Recommended:
- foreign keys on relationships;
- `body IS NOT NULL`;
- `body_size >= 0`;
- `attempt_number >= 1`;
- unique `(source_id, dedup_key)` where `dedup_key IS NOT NULL`;
- `succeeded` delivery requires `completed_at`;
- `pending` delivery requires `next_attempt_at`;
- `in_flight` delivery requires lease fields;
- `dead` delivery is excluded from automatic scheduling.

## Index strategy

Start from actual query patterns:
- events by project/time;
- pending deliveries by status/time;
- destination delivery history;
- deliveries by event (`deliveries_event_id_idx` — `GET
  /api/v1/events/:id`'s delivery-summary lookup);
- attempts by delivery/attempt number.

Do not add indexes without a query or constraint justification.

## Retention

Retention is an operational concern. The schema must support future event/attempt
retention without making historical queries dependent on permanent storage.
