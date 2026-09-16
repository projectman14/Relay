import { and, eq } from 'drizzle-orm';

import type { RelayDb } from '../client.js';
import { deliveries, events, replayRequests } from '../schema.js';
import type { DeliveryRow } from './leases.js';

/**
 * Replay — docs/04-DELIVERY-ENGINE.md "Replay" / ADR-007. Replay never
 * rewrites the original delivery; it creates a brand-new delivery row
 * referencing the same event, with `replayed_from` lineage. The new
 * delivery is otherwise an entirely ordinary `pending` delivery — it goes
 * through the exact same Redis-scheduler -> PostgreSQL-claim ->
 * destination-admission -> HTTP-executor pipeline as any other delivery.
 * Nothing in this module (or anywhere else) special-cases "this is a
 * replay" past the moment this row is created.
 */

/** Statuses eligible for replay — docs/04-DELIVERY-ENGINE.md "Replay
 * eligibility": a delivery that has reached a terminal failure state.
 * `succeeded` is deliberately excluded (replaying a successful delivery
 * is a distinct "re-send" concept the product hasn't specified yet, and
 * conservatively excluding it avoids inventing that decision here);
 * `pending`/`in_flight`/`paused` are already schedulable or in-progress
 * through the normal pipeline and have no terminal outcome to react to. */
const REPLAYABLE_STATUSES: ReadonlySet<string> = new Set(['failed', 'dead']);

export type ReplayEligibility =
  | { eligible: true }
  | { eligible: false; reason: 'not_found' | 'not_eligible'; currentStatus?: string };

export interface ReplayDeliveryInput {
  originalDeliveryId: string;
  projectId: string;
  idempotencyKey: string;
  now: Date;
}

export type ReplayDeliveryResult =
  | { outcome: 'not_found' }
  | { outcome: 'not_eligible'; currentStatus: string }
  | { outcome: 'replayed'; delivery: DeliveryRow; idempotent: boolean; sourceId: string };

/**
 * Creates a new replay delivery for `originalDeliveryId`, atomically and
 * idempotently under `(originalDeliveryId, idempotencyKey)` — see
 * `replayRequests`'s doc comment in `schema.ts` for the full mechanism.
 *
 * Everything — eligibility check, new delivery insert, idempotency-key
 * insert — happens inside one transaction. If the idempotency insert
 * conflicts (this exact key already replayed this delivery), the entire
 * transaction rolls back, including the new delivery row just inserted —
 * no orphan delivery is ever left behind — and a follow-up read returns
 * the winning replay's delivery instead. `idempotent: true` on the
 * result distinguishes "this call created the replay" from "this call
 * returned an already-existing replay" for logging/metrics.
 *
 * Ownership: `projectId` must be the authenticated caller's project
 * (derived server-side from the API key — never trust a client-supplied
 * project ID). The eligibility/ownership check joins through `events` to
 * confirm the original delivery actually belongs to that project;
 * `not_found` is returned identically whether the delivery doesn't exist
 * at all or belongs to a different project, so this endpoint never
 * reveals cross-project existence.
 */
export async function replayDelivery(
  db: RelayDb,
  input: ReplayDeliveryInput,
): Promise<ReplayDeliveryResult> {
  try {
    return await db.transaction(async (tx) => {
      const [original] = await tx
        .select({
          delivery: deliveries,
          eventProjectId: events.projectId,
          eventSourceId: events.sourceId,
        })
        .from(deliveries)
        .innerJoin(events, eq(events.id, deliveries.eventId))
        .where(
          and(eq(deliveries.id, input.originalDeliveryId), eq(events.projectId, input.projectId)),
        )
        .limit(1);

      if (!original) {
        return { outcome: 'not_found' as const };
      }
      if (!REPLAYABLE_STATUSES.has(original.delivery.status)) {
        return { outcome: 'not_eligible' as const, currentStatus: original.delivery.status };
      }

      // ADR-007 lineage: replaying a replay preserves the ROOT original,
      // never chains (D3.replayed_from = D1, not D2) — see
      // docs/04-DELIVERY-ENGINE.md "Replay-of-replay".
      const rootDeliveryId = original.delivery.replayedFrom ?? original.delivery.id;

      const [newDelivery] = await tx
        .insert(deliveries)
        .values({
          eventId: original.delivery.eventId,
          destinationId: original.delivery.destinationId,
          status: 'pending',
          attemptCount: 0,
          nextAttemptAt: input.now,
          leaseOwner: null,
          leaseExpiresAt: null,
          completedAt: null,
          replayedFrom: rootDeliveryId,
        })
        .returning();

      const inserted = await tx
        .insert(replayRequests)
        .values({
          originalDeliveryId: input.originalDeliveryId,
          idempotencyKey: input.idempotencyKey,
          replayDeliveryId: newDelivery!.id,
          projectId: input.projectId,
        })
        .onConflictDoNothing({
          target: [replayRequests.originalDeliveryId, replayRequests.idempotencyKey],
        })
        .returning();

      if (inserted.length > 0) {
        return {
          outcome: 'replayed' as const,
          delivery: newDelivery!,
          idempotent: false,
          sourceId: original.eventSourceId,
        };
      }

      // Conflict: someone else already replayed this (delivery, key)
      // pair — throwing inside the transaction callback rolls back
      // everything in it, including the new delivery row just inserted
      // above, so no orphan delivery is ever left behind. Caught below;
      // the winning row is read back outside this transaction.
      throw new ReplayIdempotencyConflict();
    });
  } catch (error) {
    if (error instanceof ReplayIdempotencyConflict) {
      const existing = await findExistingReplay(db, input.originalDeliveryId, input.idempotencyKey);
      if (!existing) {
        // Should not happen — the conflict proves a row exists — but
        // fail closed rather than fabricate a result.
        throw new Error('replay idempotency conflict but no existing row found');
      }
      return {
        outcome: 'replayed',
        delivery: existing.delivery,
        idempotent: true,
        sourceId: existing.sourceId,
      };
    }
    throw error;
  }
}

class ReplayIdempotencyConflict extends Error {}

async function findExistingReplay(
  db: RelayDb,
  originalDeliveryId: string,
  idempotencyKey: string,
): Promise<{ delivery: DeliveryRow; sourceId: string } | null> {
  const rows = await db
    .select({ delivery: deliveries, sourceId: events.sourceId })
    .from(replayRequests)
    .innerJoin(deliveries, eq(deliveries.id, replayRequests.replayDeliveryId))
    .innerJoin(events, eq(events.id, deliveries.eventId))
    .where(
      and(
        eq(replayRequests.originalDeliveryId, originalDeliveryId),
        eq(replayRequests.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export type { DeliveryRow };
