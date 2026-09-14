import { and, eq, sql } from 'drizzle-orm';

import type { RelayDb } from '../client.js';
import { deliveries, events } from '../schema.js';

export type EventRow = typeof events.$inferSelect;

export type NewEventInput = typeof events.$inferInsert;

export interface NewDeliveryInput {
  destinationId: string;
  status: 'pending';
  attemptCount: number;
  nextAttemptAt: Date | null;
  leaseExpiresAt: Date | null;
  leaseOwner: string | null;
  completedAt: Date | null;
}

export interface IngestEventResult {
  event: EventRow;
  /** `true` when this webhook was already processed (same source + dedup_key). */
  duplicate: boolean;
}

/**
 * Atomically persists a new event and its intended deliveries — the
 * critical invariant from docs/02-ARCHITECTURE.md "Ingest path": the event
 * and every intended delivery either all commit together, or none do. The
 * caller (apps/api) must not acknowledge the webhook until this resolves
 * successfully.
 *
 * Deduplication is race-safe by construction: `INSERT ... ON CONFLICT DO
 * NOTHING` against the `events_source_dedup_key_unique` partial index is
 * atomic at the database level, so two concurrent requests with the same
 * `(sourceId, dedupKey)` cannot both "win" — exactly one inserts, the
 * other observes the conflict and looks up the winner's row. When
 * `dedupKey` is `null`, the partial index never matches, so the insert
 * always succeeds (an event with no dedup key is always independently
 * processable — docs/03-DATA-MODEL.md "Constraints").
 *
 * On conflict (a genuine duplicate), no delivery rows are inserted — the
 * original request's transaction already created them.
 */
export async function ingestEvent(
  db: RelayDb,
  input: { event: NewEventInput; deliveries: NewDeliveryInput[] },
): Promise<IngestEventResult> {
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(events)
      .values(input.event)
      .onConflictDoNothing({
        target: [events.sourceId, events.dedupKey],
        where: sql`${events.dedupKey} IS NOT NULL`,
      })
      .returning();

    const newEvent = inserted[0];
    if (newEvent) {
      if (input.deliveries.length > 0) {
        await tx.insert(deliveries).values(
          input.deliveries.map((delivery) => ({
            eventId: newEvent.id,
            ...delivery,
          })),
        );
      }
      return { event: newEvent, duplicate: false };
    }

    // Conflict path: only reachable when dedupKey is non-null (the partial
    // index has no effect on null dedupKey rows, so those always insert).
    const dedupKey = input.event.dedupKey;
    if (dedupKey == null) {
      throw new Error('ingestEvent: unexpected conflict on an event with no dedup key');
    }

    const [existing] = await tx
      .select()
      .from(events)
      .where(and(eq(events.sourceId, input.event.sourceId), eq(events.dedupKey, dedupKey)))
      .limit(1);

    if (!existing) {
      throw new Error('ingestEvent: conflict reported but no existing event found');
    }

    return { event: existing, duplicate: true };
  });
}
