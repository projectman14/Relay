import { and, eq } from 'drizzle-orm';

import type { RelayDb } from '../client.js';
import { attempts, deliveries, destinations, events } from '../schema.js';
import type { DestinationRow } from './destinations.js';
import type { EventRow } from './ingest.js';
import type { DeliveryRow } from './leases.js';

export type AttemptRow = typeof attempts.$inferSelect;

export interface DeliveryExecutionContext {
  delivery: DeliveryRow;
  event: EventRow;
  destination: DestinationRow;
}

/**
 * Loads everything the HTTP delivery executor needs for a just-claimed
 * delivery: the delivery row itself, the immutable event it originated
 * from, and the destination it targets. A separate query from the claim
 * itself (`claimPendingDelivery`) — the claim's conditional UPDATE only
 * needs `deliveries`, and keeping it that way avoids widening that
 * query's lock footprint. Returns `null` if the delivery no longer
 * exists, which should not happen for a delivery this worker just
 * claimed, but is handled defensively rather than assumed away.
 */
export async function loadDeliveryExecutionContext(
  db: RelayDb,
  deliveryId: string,
): Promise<DeliveryExecutionContext | null> {
  const rows = await db
    .select({ delivery: deliveries, event: events, destination: destinations })
    .from(deliveries)
    .innerJoin(events, eq(events.id, deliveries.eventId))
    .innerJoin(destinations, eq(destinations.id, deliveries.destinationId))
    .where(eq(deliveries.id, deliveryId))
    .limit(1);

  return rows[0] ?? null;
}

export interface RecordAttemptOutcomeInput {
  deliveryId: string;
  /** Must match the lease owner recorded at claim time — the conditional
   * UPDATE below is the enforcement point, not merely documentation. */
  workerId: string;

  /** The attempt row to persist — the actual outbound HTTP execution that
   * happened, independent of whether this worker still owns the lease by
   * the time this commits (see module doc). */
  attemptNumber: number;
  attemptStartedAt: Date;
  durationMs: number;
  statusCode: number | null;
  responseHeaders: Record<string, string> | null;
  responseBody: Buffer | null;
  responseBodyTruncated: boolean;
  error: string | null;

  /** The new delivery state to apply — computed by the caller via
   * `@relay/core`'s `recordAttemptResult` (this package does not
   * duplicate classification/state-machine rules; see leases.ts's doc
   * comment for the same principle applied to claim/lease queries). Only
   * applied if this worker still holds the lease at commit time. */
  newStatus: 'succeeded' | 'failed' | 'pending' | 'dead';
  newAttemptCount: number;
  newNextAttemptAt: Date | null;
  newCompletedAt: Date | null;
}

export interface RecordAttemptOutcomeResult {
  attemptId: string;
  /**
   * `false` means the conditional delivery UPDATE affected zero rows —
   * this worker no longer owned the lease (lost to expiry + another
   * worker's claim) by the time the HTTP attempt finished. The attempt
   * row above is still committed (it records what actually happened over
   * HTTP, regardless of lease ownership — see docs/04-DELIVERY-ENGINE.md
   * "Important crash window"), but the delivery row is left untouched:
   * whoever currently owns it (or the reaper, if it's mid-recovery) is
   * responsible for it. Callers MUST NOT treat the delivery as having
   * reached `newStatus` when this is `false`, and MUST NOT schedule a
   * retry into Redis for it.
   */
  ownershipRetained: boolean;
}

/**
 * Atomically commits one outbound HTTP execution's result: an `attempts`
 * row, and — conditioned on continued lease ownership — the resulting
 * delivery state transition. This is the database side of
 * docs/04-DELIVERY-ENGINE.md's central execution-outcome invariant: "the
 * attempt and the corresponding delivery outcome are committed atomically
 * when possible," and "before committing the final delivery outcome,
 * ensure the worker still owns the delivery lease."
 *
 * The delivery UPDATE's WHERE clause (`status = 'in_flight' AND
 * lease_owner = :workerId`) is the ownership check — not an in-memory
 * flag, not a value read earlier in the request lifecycle, but the same
 * live re-check pattern used throughout `leases.ts`. If it affects zero
 * rows, PostgreSQL simply leaves the delivery row as some other actor
 * (a new claimant, or a lease recovered but not yet reclaimed) already
 * has it — this function never overwrites that.
 *
 * `attemptNumber` collisions (two workers computing the same "next"
 * attempt number after a lease was lost and recovered mid-flight — the
 * race docs/04-DELIVERY-ENGINE.md's crash window describes) are caught by
 * the `attempts_delivery_attempt_number_unique` constraint: the losing
 * transaction's INSERT throws, the whole transaction rolls back
 * (including its delivery UPDATE, whether or not that would have
 * succeeded), and the caller sees a rejected promise rather than
 * corrupted state. Callers should treat a unique-violation error here the
 * same as `ownershipRetained: false` — a stale execution that lost the
 * race, not a hard failure.
 */
export async function recordAttemptOutcome(
  db: RelayDb,
  input: RecordAttemptOutcomeInput,
): Promise<RecordAttemptOutcomeResult> {
  return db.transaction(async (tx) => {
    const [attempt] = await tx
      .insert(attempts)
      .values({
        deliveryId: input.deliveryId,
        attemptNumber: input.attemptNumber,
        startedAt: input.attemptStartedAt,
        durationMs: input.durationMs,
        statusCode: input.statusCode,
        responseHeaders: input.responseHeaders,
        responseBody: input.responseBody,
        responseBodyTruncated: input.responseBodyTruncated,
        error: input.error,
      })
      .returning();

    const updated = await tx
      .update(deliveries)
      .set({
        status: input.newStatus,
        attemptCount: input.newAttemptCount,
        nextAttemptAt: input.newNextAttemptAt,
        completedAt: input.newCompletedAt,
        leaseOwner: null,
        leaseExpiresAt: null,
      })
      .where(
        and(
          eq(deliveries.id, input.deliveryId),
          eq(deliveries.status, 'in_flight'),
          eq(deliveries.leaseOwner, input.workerId),
        ),
      )
      .returning({ id: deliveries.id });

    return { attemptId: attempt!.id, ownershipRetained: updated.length > 0 };
  });
}
