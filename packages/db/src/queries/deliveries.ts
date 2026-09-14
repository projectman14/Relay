import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';

import type { RelayDb } from '../client.js';
import { deliveries } from '../schema.js';

export interface SchedulableDeliveryCursor {
  nextAttemptAt: Date;
  id: string;
}

export interface SchedulableDelivery {
  id: string;
  nextAttemptAt: Date;
}

export interface FindSchedulableDeliveriesInput {
  /** Only deliveries due at or before this time are returned — see
   * apps/worker's reconciliation horizon. */
  horizon: Date;
  limit: number;
  /** Keyset cursor (ADR-008) — the last row from the previous page. */
  cursor?: SchedulableDeliveryCursor | null;
}

/**
 * Finds `pending` deliveries due at or before `horizon`, ordered by
 * `(next_attempt_at, id)` for stable keyset pagination — never OFFSET
 * (ADR-008). Backs reconciliation (docs/04-DELIVERY-ENGINE.md
 * "Reconciliation"): it re-derives "what should be schedulable in Redis"
 * directly from PostgreSQL, the source of truth (ADR-001).
 *
 * Uses the existing `deliveries_pending_schedulable_idx` partial index
 * (`(next_attempt_at) WHERE status = 'pending'`) rather than a full table
 * scan — callers control cost by bounding `horizon` and `limit`, not by
 * this query itself.
 */
export async function findSchedulableDeliveries(
  db: RelayDb,
  input: FindSchedulableDeliveriesInput,
): Promise<SchedulableDelivery[]> {
  const conditions = [
    eq(deliveries.status, 'pending'),
    lte(deliveries.nextAttemptAt, input.horizon),
  ];

  if (input.cursor) {
    conditions.push(
      sql`(${deliveries.nextAttemptAt}, ${deliveries.id}) > (${input.cursor.nextAttemptAt.toISOString()}, ${input.cursor.id})`,
    );
  }

  const rows = await db
    .select({ id: deliveries.id, nextAttemptAt: deliveries.nextAttemptAt })
    .from(deliveries)
    .where(and(...conditions))
    .orderBy(asc(deliveries.nextAttemptAt), asc(deliveries.id))
    .limit(input.limit);

  // `next_attempt_at` is DB-guaranteed non-null for `pending` rows
  // (`deliveries_pending_has_next_attempt_at` CHECK) — Drizzle's static
  // type doesn't know that, so this narrows it defensively rather than
  // trusting the constraint blindly. A row failing this would indicate a
  // constraint/migration mismatch, not a normal runtime condition.
  return rows.filter((row): row is SchedulableDelivery => row.nextAttemptAt !== null);
}

/**
 * Looks up the current authoritative status for a set of delivery IDs.
 * Used by reconciliation's stale-entry check
 * (docs/04-DELIVERY-ENGINE.md "Reconciliation": "ignore/remove stale
 * Redis entries") — a delivery ID sitting in Redis's ready window whose
 * PostgreSQL status is no longer `pending` (succeeded, failed, dead,
 * paused, or already claimed/`in_flight`) is stale and safe to remove
 * from Redis; this never mutates PostgreSQL. An ID with no matching row
 * (e.g. it was never a real delivery) is simply absent from the returned
 * map — callers should treat that the same as "not pending."
 */
export async function findDeliveryStatuses(
  db: RelayDb,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();

  const rows = await db
    .select({ id: deliveries.id, status: deliveries.status })
    .from(deliveries)
    .where(inArray(deliveries.id, ids as string[]));

  return new Map(rows.map((row) => [row.id, row.status]));
}
