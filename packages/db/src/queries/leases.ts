import { and, eq, lte, sql } from 'drizzle-orm';

import type { RelayDb } from '../client.js';
import { deliveries } from '../schema.js';

export type DeliveryRow = typeof deliveries.$inferSelect;

/**
 * Worker lease lifecycle — the PostgreSQL side of
 * docs/04-DELIVERY-ENGINE.md "Authoritative claim" and "Lease lifecycle".
 * Every operation here is a single conditional UPDATE: PostgreSQL's row
 * lock plus its WHERE-clause re-check on lock acquisition (standard READ
 * COMMITTED behavior) is what makes each of these atomic and race-safe
 * against concurrent callers, without needing application-level locking.
 *
 * These intentionally do NOT go through `@relay/core`'s
 * `claimDelivery`/`expireLease` domain functions, even though the
 * semantics match: those operate on an in-memory `DeliverySnapshot`
 * (read, validate, produce a new snapshot), which would require a
 * separate read before the write here — reintroducing exactly the race
 * window a single conditional UPDATE avoids. The conditional UPDATE's
 * WHERE clause *is* the validation.
 */

export interface ClaimPendingDeliveryInput {
  deliveryId: string;
  workerId: string;
  now: Date;
  leaseDurationMs: number;
}

/**
 * The authoritative claim: `PENDING` (due) → `IN_FLIGHT` + lease, exactly
 * the conditional UPDATE documented in docs/04-DELIVERY-ENGINE.md
 * "Authoritative claim". Returns `null` if the delivery is not currently
 * claimable — already succeeded/failed/dead/paused, already `in_flight`
 * (claimed by someone else), not yet due, or no longer exists. Zero rows
 * affected is the normal "this candidate is stale" outcome, not an error.
 *
 * Does NOT increment `attempt_count` — claiming is not an attempt (see
 * docs/04-DELIVERY-ENGINE.md "Attempt lifecycle").
 */
export async function claimPendingDelivery(
  db: RelayDb,
  input: ClaimPendingDeliveryInput,
): Promise<DeliveryRow | null> {
  const leaseExpiresAt = new Date(input.now.getTime() + input.leaseDurationMs);

  const rows = await db
    .update(deliveries)
    .set({
      status: 'in_flight',
      leaseOwner: input.workerId,
      leaseExpiresAt,
    })
    .where(
      and(
        eq(deliveries.id, input.deliveryId),
        eq(deliveries.status, 'pending'),
        lte(deliveries.nextAttemptAt, input.now),
      ),
    )
    .returning();

  return rows[0] ?? null;
}

export interface RenewDeliveryLeaseInput {
  deliveryId: string;
  workerId: string;
  newLeaseExpiresAt: Date;
}

/**
 * Extends an owned lease. Requires the delivery to still be `in_flight`
 * AND owned by `workerId` — a different worker (e.g. one that took over
 * after this worker's lease already expired and was recovered) can never
 * renew this worker's stale claim. Returns `false` if the affected row
 * count is zero, meaning the caller no longer owns this delivery and
 * MUST stop treating it as owned (stop any further renewal, do not act
 * on the result of whatever it was doing).
 */
export async function renewDeliveryLease(
  db: RelayDb,
  input: RenewDeliveryLeaseInput,
): Promise<boolean> {
  const rows = await db
    .update(deliveries)
    .set({ leaseExpiresAt: input.newLeaseExpiresAt })
    .where(
      and(
        eq(deliveries.id, input.deliveryId),
        eq(deliveries.status, 'in_flight'),
        eq(deliveries.leaseOwner, input.workerId),
      ),
    )
    .returning({ id: deliveries.id });

  return rows.length > 0;
}

export interface ReleaseDeliveryLeaseInput {
  deliveryId: string;
  workerId: string;
  /** When the delivery should next become schedulable — the caller
   * decides this based on why admission couldn't proceed (e.g. a
   * rate-limiter's precise retry delay, a circuit's cooldown end, or a
   * short bounded backoff for "concurrency full" — see
   * `apps/worker/src/execution/destination-admission.ts`). */
  nextAttemptAt: Date;
}

/**
 * Voluntarily releases an owned lease back to `PENDING`, without
 * recording any attempt — for admission control (destination circuit
 * open, rate-limited, or concurrency full: docs/04-DELIVERY-ENGINE.md
 * "Destination concurrency" / "Rate limiting" / "Circuit breaker"). A
 * worker must never hold a PostgreSQL lease indefinitely while waiting
 * for Redis-coordinated capacity — this is the same shape as
 * `recoverExpiredLeases`'s per-row effect, but caller-initiated (this
 * worker still holds the lease and is choosing to give it up) rather
 * than reaper-initiated (the lease already expired), and with a
 * caller-supplied `next_attempt_at` rather than "now".
 *
 * Same ownership-aware conditional UPDATE as every other lease
 * operation here: requires `status = 'in_flight' AND lease_owner =
 * :workerId`, so a worker that has already lost its lease (e.g. racing
 * the reaper) can never release/reschedule a delivery it no longer
 * owns. Returns `false` if the affected row count is zero — the caller
 * must not treat the delivery as its own responsibility past that
 * point.
 *
 * Does NOT increment `attempt_count`: no HTTP request was made (see
 * `apps/worker/src/execution/delivery-executor.ts`'s admission-rejection
 * path).
 */
export async function releaseDeliveryLease(
  db: RelayDb,
  input: ReleaseDeliveryLeaseInput,
): Promise<boolean> {
  const rows = await db
    .update(deliveries)
    .set({
      status: 'pending',
      nextAttemptAt: input.nextAttemptAt,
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

  return rows.length > 0;
}

export interface RecoverExpiredLeasesInput {
  now: Date;
  limit: number;
}

/**
 * The expired-lease reaper's core operation: `IN_FLIGHT` deliveries whose
 * lease has expired go back to `PENDING`, immediately schedulable
 * (`next_attempt_at = now`), with the lease cleared. Does NOT increment
 * `attempt_count` — a worker crash is not an HTTP failure; no attempt
 * result exists to record (docs/04-DELIVERY-ENGINE.md "Lease lifecycle":
 * "Lease expiry is not itself an HTTP failure").
 *
 * Bounded (`limit`) and uses `FOR UPDATE SKIP LOCKED` on the candidate
 * subquery: safe to run from multiple concurrent reaper instances (e.g.
 * one per worker process) without them blocking each other or
 * double-processing the same row — each concurrent call gets a disjoint
 * set of rows. A plain conditional UPDATE (no subquery) would already be
 * correct for a *single* reaper, but SKIP LOCKED is what keeps *multiple*
 * concurrent reapers from serializing behind each other's row locks.
 *
 * Returns the recovered delivery IDs (for logging/metrics — never as a
 * Prometheus label, since this is unbounded).
 */
export async function recoverExpiredLeases(
  db: RelayDb,
  input: RecoverExpiredLeasesInput,
): Promise<string[]> {
  const result = await db.execute<{ id: string }>(sql`
    UPDATE deliveries
    SET status = 'pending',
        next_attempt_at = ${input.now.toISOString()},
        lease_owner = NULL,
        lease_expires_at = NULL
    WHERE id IN (
      SELECT id FROM deliveries
      WHERE status = 'in_flight' AND lease_expires_at <= ${input.now.toISOString()}
      ORDER BY lease_expires_at
      LIMIT ${input.limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id
  `);

  return result.rows.map((row) => row.id);
}
