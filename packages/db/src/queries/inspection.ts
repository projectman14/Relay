import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';

import type { RelayDb } from '../client.js';
import { attempts, deliveries, destinations, events } from '../schema.js';
import type { DestinationRow } from './destinations.js';
import type { AttemptRow } from './execution.js';
import type { EventRow } from './ingest.js';
import type { DeliveryRow } from './leases.js';

/**
 * Operator-facing delivery inspection, attempt history, DLQ listing, and
 * payload retrieval — docs/05-API.md "Deliveries"/"DLQ". Every query here
 * that resolves a specific delivery/event scopes by the authenticated
 * caller's `projectId` in the query itself (joined through `events`,
 * which is always present and always carries `project_id`), not as a
 * post-fetch check — a delivery belonging to another project is
 * indistinguishable from a nonexistent one to these functions, so route
 * handlers get a uniform `null`/empty result to turn into a 404 either
 * way (docs/06-SECURITY.md: never leak cross-project existence).
 */

export interface DeliveryDetail {
  delivery: DeliveryRow;
  event: EventRow;
  destination: DestinationRow;
}

/** Fetches one delivery with its event and destination, scoped to
 * `projectId`. Returns `null` if the delivery doesn't exist OR belongs to
 * a different project — the two cases are deliberately indistinguishable
 * to the caller. */
export async function findDeliveryForProject(
  db: RelayDb,
  input: { deliveryId: string; projectId: string },
): Promise<DeliveryDetail | null> {
  const rows = await db
    .select({ delivery: deliveries, event: events, destination: destinations })
    .from(deliveries)
    .innerJoin(events, eq(events.id, deliveries.eventId))
    .innerJoin(destinations, eq(destinations.id, deliveries.destinationId))
    .where(and(eq(deliveries.id, input.deliveryId), eq(events.projectId, input.projectId)))
    .limit(1);

  return rows[0] ?? null;
}

export interface ListAttemptsInput {
  deliveryId: string;
  limit: number;
  /** Keyset cursor: the last-seen `attempt_number` from the previous
   * page. Ordering is `attempt_number DESC` (most recent first), using
   * the existing `attempts_delivery_attempt_number_unique` index — no new
   * index needed (task guidance: don't add one without justification). */
  cursor?: number | null;
}

export async function listAttemptsForDelivery(
  db: RelayDb,
  input: ListAttemptsInput,
): Promise<AttemptRow[]> {
  const conditions = [eq(attempts.deliveryId, input.deliveryId)];
  if (input.cursor != null) {
    conditions.push(sql`${attempts.attemptNumber} < ${input.cursor}`);
  }

  return db
    .select()
    .from(attempts)
    .where(and(...conditions))
    .orderBy(desc(attempts.attemptNumber))
    .limit(input.limit);
}

/** Scoped, project-checked raw payload retrieval — docs/05-API.md
 * "Payload retrieval": exact original bytes, never re-serialized.
 * Returns `null` under the same "not found OR not yours" rule as
 * `findDeliveryForProject`. */
export async function getDeliveryEventPayload(
  db: RelayDb,
  input: { deliveryId: string; projectId: string },
): Promise<{ body: Buffer; contentType: string | null } | null> {
  const rows = await db
    .select({ body: events.body, contentType: events.contentType })
    .from(deliveries)
    .innerJoin(events, eq(events.id, deliveries.eventId))
    .where(and(eq(deliveries.id, input.deliveryId), eq(events.projectId, input.projectId)))
    .limit(1);

  return rows[0] ?? null;
}

export interface DlqEntry {
  delivery: DeliveryRow;
  event: Pick<EventRow, 'id' | 'sourceId' | 'receivedAt'>;
  destination: Pick<DestinationRow, 'id' | 'name' | 'url'>;
  lastAttempt: AttemptRow | null;
}

export interface DlqCursor {
  createdAt: Date;
  id: string;
}

export interface ListDlqInput {
  projectId: string;
  limit: number;
  cursor?: DlqCursor | null;
  destinationId?: string;
  sourceId?: string;
  createdAfter?: Date;
  createdBefore?: Date;
}

export interface ListDeliveriesInput {
  projectId: string;
  limit: number;
  cursor?: DlqCursor | null;
  /** Omitted = every status (the general delivery list, PR 13's
   * dashboard "Deliveries" page). A specific status narrows it — see
   * `listDlqEntries` below, which is this function with `status:
   * 'dead'` fixed, preserving its exact prior query behavior. */
  status?: string;
  destinationId?: string;
  sourceId?: string;
  createdAfter?: Date;
  createdBefore?: Date;
}

/**
 * Lists deliveries for a project, newest first, keyset-paginated on
 * `(created_at, id)` DESC, each with its most recent attempt (a single
 * bounded follow-up query over just this page's delivery IDs — never
 * N+1, never unbounded). The shared implementation behind both
 * `GET /api/v1/deliveries` (docs/05-API.md "Deliveries") and
 * `listDlqEntries` (docs/04-DELIVERY-ENGINE.md "Dead letter queue").
 */
export async function listDeliveriesForProject(
  db: RelayDb,
  input: ListDeliveriesInput,
): Promise<DlqEntry[]> {
  const conditions = [eq(events.projectId, input.projectId)];

  if (input.status) conditions.push(eq(deliveries.status, input.status));
  if (input.destinationId) conditions.push(eq(deliveries.destinationId, input.destinationId));
  if (input.sourceId) conditions.push(eq(events.sourceId, input.sourceId));
  if (input.createdAfter) conditions.push(gte(deliveries.createdAt, input.createdAfter));
  if (input.createdBefore) conditions.push(lte(deliveries.createdAt, input.createdBefore));
  if (input.cursor) {
    conditions.push(
      sql`(${deliveries.createdAt}, ${deliveries.id}) < (${input.cursor.createdAt.toISOString()}, ${input.cursor.id})`,
    );
  }

  const page = await db
    .select({
      delivery: deliveries,
      eventId: events.id,
      eventSourceId: events.sourceId,
      eventReceivedAt: events.receivedAt,
      destinationId: destinations.id,
      destinationName: destinations.name,
      destinationUrl: destinations.url,
    })
    .from(deliveries)
    .innerJoin(events, eq(events.id, deliveries.eventId))
    .innerJoin(destinations, eq(destinations.id, deliveries.destinationId))
    .where(and(...conditions))
    .orderBy(desc(deliveries.createdAt), desc(deliveries.id))
    .limit(input.limit);

  if (page.length === 0) return [];

  const deliveryIds = page.map((row) => row.delivery.id);
  const lastAttempts = await db
    .select()
    .from(attempts)
    .where(
      and(
        inArray(attempts.deliveryId, deliveryIds),
        sql`${attempts.attemptNumber} = (
          SELECT MAX(a2.attempt_number) FROM attempts a2 WHERE a2.delivery_id = ${attempts.deliveryId}
        )`,
      ),
    );
  const lastAttemptByDelivery = new Map(lastAttempts.map((a) => [a.deliveryId, a]));

  return page.map((row) => ({
    delivery: row.delivery,
    event: { id: row.eventId, sourceId: row.eventSourceId, receivedAt: row.eventReceivedAt },
    destination: { id: row.destinationId, name: row.destinationName, url: row.destinationUrl },
    lastAttempt: lastAttemptByDelivery.get(row.delivery.id) ?? null,
  }));
}

/** `listDeliveriesForProject` with `status: 'dead'` fixed — preserves
 * this function's exact prior behavior/signature; see that function's
 * doc comment for the shared query. */
export async function listDlqEntries(db: RelayDb, input: ListDlqInput): Promise<DlqEntry[]> {
  return listDeliveriesForProject(db, { ...input, status: 'dead' });
}
