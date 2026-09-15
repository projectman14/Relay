/**
 * Drizzle table definitions for Relay's durable PostgreSQL state.
 *
 * PostgreSQL is the source of truth for durable Relay state (ADR-001).
 * This schema implements the entities documented in docs/03-DATA-MODEL.md:
 *
 *   Project
 *    ├── Source
 *    │    └── Event
 *    │         └── Delivery ──> Destination
 *    │                └── Attempt
 *    └── Destination
 *
 * `project_id` is the current logical ownership boundary (self-hosted MVP
 * scope — no SaaS tenant/organization hierarchy; see CLAUDE.md).
 *
 * Only structural, database-owned invariants are enforced here (NOT NULL,
 * foreign keys, CHECK constraints on shape/ranges, uniqueness). The delivery
 * state machine itself is implemented in application/domain code, not
 * encoded as a full state machine in SQL — see docs/04-DELIVERY-ENGINE.md.
 */

import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * PostgreSQL `bytea` column, mapped to a Node `Buffer`. drizzle-orm's
 * pg-core does not ship a built-in `bytea` helper (unlike `text`/`jsonb`),
 * and `node-postgres` already decodes `bytea` results as `Buffer`, so this
 * is a thin passthrough rather than a real (de)serialization step.
 *
 * Defined inline (rather than in a separate module) because drizzle-kit's
 * schema loader does not resolve this package's NodeNext-style relative
 * `.js` imports across files.
 */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

/**
 * Ownership boundary. See docs/03-DATA-MODEL.md "projects".
 */
export const projects = pgTable('projects', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Inbound provider endpoint/configuration. See docs/03-DATA-MODEL.md
 * "sources". Source IDs are treated as credentials (high entropy) — the
 * default UUID v4 primary key satisfies that.
 *
 * `signing_secret_ciphertext` holds application-layer-encrypted bytes (see
 * docs/06-SECURITY.md "Secret management" and apps/api's ENCRYPTION_KEY).
 * This package never decrypts secrets; it only persists/retrieves
 * ciphertext.
 *
 * `signing_secret_ciphertext` is nullable: `null` means this source has no
 * signature verification configured, and inbound requests are accepted
 * without a signature check. docs/03-DATA-MODEL.md does not state
 * nullability either way; this corrects the original schema PR, which made
 * the column NOT NULL without considering the "source without a configured
 * verification mechanism" case ingestion needs to represent — see
 * CHANGELOG.md.
 */
export const sources = pgTable('sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'restrict' }),
  name: text('name').notNull(),
  provider: text('provider').notNull(),
  signingSecretCiphertext: text('signing_secret_ciphertext'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
});

/**
 * HTTP delivery configuration. See docs/03-DATA-MODEL.md "destinations".
 *
 * Ownership follows the project (per the ERD in docs/03-DATA-MODEL.md:
 * `PROJECT ||--o{ DESTINATION : owns`). `source_id` is an optional
 * routing/scoping field, not an ownership relationship — the ERD does not
 * show a SOURCE-DESTINATION edge, so it is nullable here rather than
 * required. See docs/03-DATA-MODEL.md for the accompanying clarification
 * note.
 */
export const destinations = pgTable(
  'destinations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    sourceId: uuid('source_id').references(() => sources.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    // Only 'http' is supported in the current (inbound-webhooks) scope;
    // kept as free text rather than a DB enum so new types don't require a
    // migration to the type itself.
    type: text('type').notNull().default('http'),
    url: text('url').notNull(),
    signingSecretCiphertext: text('signing_secret_ciphertext').notNull(),
    maxConcurrency: integer('max_concurrency').notNull().default(5),
    rateLimitRps: integer('rate_limit_rps'),
    // Validated at the application/domain layer, not in the database —
    // see docs/04-DELIVERY-ENGINE.md "Backoff".
    retryPolicy: jsonb('retry_policy').notNull().default({}),
    circuitState: text('circuit_state').notNull().default('closed'),
    circuitOpenedAt: timestamp('circuit_opened_at', { withTimezone: true }),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('destinations_max_concurrency_positive', sql`${table.maxConcurrency} > 0`),
    check(
      'destinations_rate_limit_rps_positive',
      sql`${table.rateLimitRps} IS NULL OR ${table.rateLimitRps} > 0`,
    ),
    check(
      'destinations_circuit_state_valid',
      sql`${table.circuitState} IN ('closed', 'open', 'half_open')`,
    ),
  ],
);

/**
 * Immutable provider input. See docs/03-DATA-MODEL.md "events".
 *
 * `id` is an application-supplied, sortable ULID (26 Crockford-base32
 * characters) rather than a database-generated key — ULID generation is
 * domain logic and stays out of this package.
 *
 * `body` is the raw request bytes (ADR-006: raw bytes are canonical for
 * signature verification). `parsed` is an optional, lazily-derived JSON
 * representation — never the source of truth.
 */
export const events = pgTable(
  'events',
  {
    id: varchar('id', { length: 26 }).primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    sourceId: uuid('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'restrict' }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    method: text('method').notNull(),
    headers: jsonb('headers').notNull(),
    // Raw request bytes — the canonical signed payload (ADR-006). Never
    // derived from `parsed`.
    body: bytea('body').notNull(),
    bodySize: integer('body_size').notNull(),
    contentType: text('content_type'),
    // `true` = a configured signature check passed; `null` = the source had
    // no verification configured, so the check was not applicable. `false`
    // is never actually persisted under the current ingestion design: an
    // invalid signature rejects the request entirely rather than creating
    // an event row (see apps/api's ingestion flow) — the column allows
    // `false` only defensively, for a possible future design that persists
    // rejected attempts for inspection.
    signatureValid: boolean('signature_valid'),
    dedupKey: text('dedup_key'),
    parsed: jsonb('parsed'),
  },
  (table) => [
    check('events_id_is_ulid_length', sql`char_length(${table.id}) = 26`),
    check('events_body_size_non_negative', sql`${table.bodySize} >= 0`),
    // Deduplication is scoped to the source; only non-null dedup keys
    // participate (a webhook without a reliable dedup key must remain
    // independently processable — docs/03-DATA-MODEL.md "Constraints").
    uniqueIndex('events_source_dedup_key_unique')
      .on(table.sourceId, table.dedupKey)
      .where(sql`${table.dedupKey} IS NOT NULL`),
    // "events by project/time" — docs/03-DATA-MODEL.md "Index strategy".
    index('events_project_received_at_idx').on(table.projectId, table.receivedAt),
  ],
);

/**
 * One event-to-destination lifecycle. See docs/03-DATA-MODEL.md
 * "deliveries" and docs/04-DELIVERY-ENGINE.md for the state machine this
 * table's rows participate in (implemented in application code, not here).
 */
export const deliveryStatusValues = [
  'pending',
  'in_flight',
  'succeeded',
  'failed',
  'dead',
  'paused',
] as const;

export const deliveries = pgTable(
  'deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: varchar('event_id', { length: 26 })
      .notNull()
      .references(() => events.id, { onDelete: 'restrict' }),
    destinationId: uuid('destination_id')
      .notNull()
      .references(() => destinations.id, { onDelete: 'restrict' }),
    status: text('status').notNull().default('pending'),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    leaseOwner: text('lease_owner'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    // ADR-007: replay creates a new delivery with lineage to the original,
    // rather than rewriting it. Self-referencing FK, so the reference is
    // wrapped in a callback with an explicit return type (drizzle's
    // documented pattern for self-references).
    replayedFrom: uuid('replayed_from').references((): AnyPgColumn => deliveries.id, {
      onDelete: 'restrict',
    }),
  },
  (table) => [
    check(
      'deliveries_status_valid',
      sql`${table.status} IN ('pending', 'in_flight', 'succeeded', 'failed', 'dead', 'paused')`,
    ),
    check('deliveries_attempt_count_non_negative', sql`${table.attemptCount} >= 0`),
    check(
      'deliveries_succeeded_has_completed_at',
      sql`${table.status} <> 'succeeded' OR ${table.completedAt} IS NOT NULL`,
    ),
    check(
      'deliveries_pending_has_next_attempt_at',
      sql`${table.status} <> 'pending' OR ${table.nextAttemptAt} IS NOT NULL`,
    ),
    check(
      'deliveries_in_flight_has_lease',
      sql`${table.status} <> 'in_flight' OR (${table.leaseOwner} IS NOT NULL AND ${table.leaseExpiresAt} IS NOT NULL)`,
    ),
    index('deliveries_replayed_from_fk')
      .on(table.replayedFrom)
      .where(sql`${table.replayedFrom} IS NOT NULL`),
    // "pending/schedulable deliveries" — the scheduler's authoritative
    // claim query filters `status = 'pending' AND next_attempt_at <= now()`
    // (docs/04-DELIVERY-ENGINE.md "Authoritative claim").
    index('deliveries_pending_schedulable_idx')
      .on(table.nextAttemptAt)
      .where(sql`${table.status} = 'pending'`),
    // "destination + created_at" — destination delivery history
    // (docs/03-DATA-MODEL.md "Index strategy").
    index('deliveries_destination_created_at_idx').on(table.destinationId, table.createdAt),
    // Expired-lease recovery (docs/04-DELIVERY-ENGINE.md "Lease
    // lifecycle" / "Crash recovery"): the reaper's bounded batch query
    // filters `status = 'in_flight' AND lease_expires_at <= now()`.
    // Without this, that query would only have the primary key to work
    // with and would scan every in_flight row on each reaper tick.
    index('deliveries_in_flight_lease_expiry_idx')
      .on(table.leaseExpiresAt)
      .where(sql`${table.status} = 'in_flight'`),
  ],
);

/**
 * One outbound HTTP execution. See docs/03-DATA-MODEL.md "attempts" and
 * docs/04-DELIVERY-ENGINE.md "Attempt lifecycle" — only actual outbound
 * executions create rows here; lease acquisition alone does not.
 *
 * Attempts are expected to become the largest table in the system and are
 * "designed for time partitioning" (docs/03-DATA-MODEL.md), but no
 * concrete partition interval/retention policy is documented yet (see
 * docs/11-OPERATIONS.md "Retention"). Introducing native PostgreSQL
 * declarative partitioning now would mean inventing that policy rather
 * than following a documented decision, so this table is partition-ready
 * (time-ordered, bounded row size) but not yet partitioned. Revisit once a
 * retention/interval policy is documented, ideally via an ADR.
 *
 * `response_body` is bounded at the database level (64 KiB) via a CHECK on
 * `octet_length` — a backstop for "bounded response body capture"
 * (docs/06-SECURITY.md). The actual truncation happens at the application
 * layer, flagged by `response_body_truncated`.
 */
const MAX_RESPONSE_BODY_BYTES = 65536;

export const attempts = pgTable(
  'attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deliveryId: uuid('delivery_id')
      .notNull()
      .references(() => deliveries.id, { onDelete: 'restrict' }),
    attemptNumber: integer('attempt_number').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    durationMs: integer('duration_ms'),
    statusCode: smallint('status_code'),
    responseHeaders: jsonb('response_headers'),
    responseBody: bytea('response_body'),
    responseBodyTruncated: boolean('response_body_truncated').notNull().default(false),
    error: text('error'),
  },
  (table) => [
    check('attempts_attempt_number_positive', sql`${table.attemptNumber} >= 1`),
    check(
      'attempts_duration_non_negative',
      sql`${table.durationMs} IS NULL OR ${table.durationMs} >= 0`,
    ),
    check(
      'attempts_status_code_valid',
      sql`${table.statusCode} IS NULL OR (${table.statusCode} >= 100 AND ${table.statusCode} <= 599)`,
    ),
    check(
      'attempts_response_body_bounded',
      sql`${table.responseBody} IS NULL OR octet_length(${table.responseBody}) <= ${sql.raw(String(MAX_RESPONSE_BODY_BYTES))}`,
    ),
    // "attempts by delivery/attempt number" — also prevents two rows from
    // claiming the same attempt number within a delivery.
    uniqueIndex('attempts_delivery_attempt_number_unique').on(
      table.deliveryId,
      table.attemptNumber,
    ),
  ],
);
