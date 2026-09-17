import { and, desc, eq, exists, gte, lte, sql } from 'drizzle-orm';

import type { RelayDb } from '../client.js';
import { deliveries, destinations, events } from '../schema.js';
import type { EventRow } from './ingest.js';

/**
 * Operator-facing event inspection — docs/05-API.md "Events". Closes a
 * real inspectability gap: an event ingested for a source with no
 * currently-configured destinations gets zero delivery rows (see
 * `packages/db/src/queries/ingest.test.ts` "creates the event with zero
 * deliveries when there are no destinations"), and until this file
 * existed, such an event's payload was unreachable through any API —
 * `GET /api/v1/deliveries/:id/payload` is keyed by a delivery ID that
 * simply doesn't exist for it. Every function here is scoped directly by
 * `events.project_id` (never a join-derived project id), under the same
 * "not found OR not yours" rule as `findSourceForProject`/
 * `findDestinationForProject`/`findDeliveryForProject` — a cross-project
 * event is indistinguishable from a nonexistent one.
 */

export interface ListEventsInput {
  projectId: string;
  limit: number;
  /** Keyset cursor: `(receivedAt, id)` DESC, matching docs/05-API.md
   * "Pagination"'s own canonical example. */
  cursor?: { receivedAt: Date; id: string } | null;
  sourceId?: string;
  /**
   * "Events having at least one delivery for this destination" — events
   * have no destination column of their own (a single event can fan out
   * to many destinations via `deliveries`), so this is a semi-join
   * (`EXISTS`), never a join that would duplicate/widen the outer event
   * rows or break keyset pagination's uniqueness assumption.
   */
  destinationId?: string;
  /** "Events having at least one delivery in this status" — same
   * semi-join reasoning as `destinationId`. When both `destinationId`
   * and `deliveryStatus` are given, they must be satisfied by the SAME
   * delivery (a single `EXISTS` with both conditions ANDed inside it),
   * not independently by possibly-different deliveries. */
  deliveryStatus?: string;
  dedupKey?: string;
  receivedAfter?: Date;
  receivedBefore?: Date;
}

/**
 * Lists events for a project, newest first, keyset-paginated on
 * `(receivedAt, id)` DESC, using the existing `events_project_received_at_idx`
 * (`(project_id, received_at)` — docs/03-DATA-MODEL.md "Index strategy")
 * for the primary project/time access path. No new index — this PR adds
 * none (see the module's own reasoning below and ADR discussion).
 *
 * Fetches `limit + 1` rows so the caller can determine `nextCursor` from
 * genuine over-fetch rather than the "a full page might mean there's
 * more" heuristic used elsewhere in this codebase — the caller is
 * responsible for slicing back to `limit` and using the presence of the
 * extra row to decide pagination, not this function.
 */
export async function listEventsForProject(
  db: RelayDb,
  input: ListEventsInput,
): Promise<EventRow[]> {
  const conditions = [eq(events.projectId, input.projectId)];

  if (input.sourceId) conditions.push(eq(events.sourceId, input.sourceId));
  if (input.dedupKey) conditions.push(eq(events.dedupKey, input.dedupKey));
  if (input.receivedAfter) conditions.push(gte(events.receivedAt, input.receivedAfter));
  if (input.receivedBefore) conditions.push(lte(events.receivedAt, input.receivedBefore));
  if (input.cursor) {
    conditions.push(
      sql`(${events.receivedAt}, ${events.id}) < (${input.cursor.receivedAt.toISOString()}, ${input.cursor.id})`,
    );
  }

  if (input.destinationId || input.deliveryStatus) {
    const deliveryConditions = [eq(deliveries.eventId, events.id)];
    if (input.destinationId) {
      deliveryConditions.push(eq(deliveries.destinationId, input.destinationId));
    }
    if (input.deliveryStatus) {
      deliveryConditions.push(eq(deliveries.status, input.deliveryStatus));
    }
    conditions.push(
      exists(
        db
          .select({ one: sql`1` })
          .from(deliveries)
          .where(and(...deliveryConditions)),
      ),
    );
  }

  return db
    .select()
    .from(events)
    .where(and(...conditions))
    .orderBy(desc(events.receivedAt), desc(events.id))
    .limit(input.limit + 1);
}

export interface EventDeliverySummary {
  deliveryId: string;
  destinationId: string;
  destinationName: string;
  status: string;
  attemptCount: number;
}

export interface EventDetail {
  event: EventRow;
  /**
   * Every delivery this event fanned out to, summary only — never the
   * full attempt history (that stays behind
   * `GET /api/v1/deliveries/:id/attempts`) and never the payload (behind
   * `GET /api/v1/events/:id/payload`). Naturally bounded by the number of
   * destinations a project has configured at ingest time — no pagination
   * needed, same reasoning `findDeliveryForProject` uses for its single
   * joined destination.
   */
  deliveries: EventDeliverySummary[];
}

/** Fetches one event with a bounded summary of its deliveries, scoped to
 * `projectId`. Returns `null` under the same "not found OR not yours"
 * rule as every other project-scoped lookup in this codebase. An event
 * with zero deliveries (source had no configured destinations at ingest
 * time) returns `deliveries: []`, not `null` — the event itself still
 * exists and is still fully inspectable. */
export async function findEventForProject(
  db: RelayDb,
  input: { eventId: string; projectId: string },
): Promise<EventDetail | null> {
  const [event] = await db
    .select()
    .from(events)
    .where(and(eq(events.id, input.eventId), eq(events.projectId, input.projectId)))
    .limit(1);
  if (!event) return null;

  const deliveryRows = await db
    .select({
      deliveryId: deliveries.id,
      destinationId: destinations.id,
      destinationName: destinations.name,
      status: deliveries.status,
      attemptCount: deliveries.attemptCount,
    })
    .from(deliveries)
    .innerJoin(destinations, eq(destinations.id, deliveries.destinationId))
    .where(eq(deliveries.eventId, event.id));

  return { event, deliveries: deliveryRows };
}

/** Scoped, project-checked raw payload retrieval — docs/05-API.md
 * "Events" "Payload retrieval": exact original bytes, never
 * re-serialized. Queries `events` directly (no join through
 * `deliveries`), so a zero-delivery event's payload is still reachable —
 * this is the specific gap this file exists to close. Returns `null`
 * under the same "not found OR not yours" rule as `findEventForProject`. */
export async function getEventPayload(
  db: RelayDb,
  input: { eventId: string; projectId: string },
): Promise<{ body: Buffer; contentType: string | null } | null> {
  const rows = await db
    .select({ body: events.body, contentType: events.contentType })
    .from(events)
    .where(and(eq(events.id, input.eventId), eq(events.projectId, input.projectId)))
    .limit(1);

  return rows[0] ?? null;
}
