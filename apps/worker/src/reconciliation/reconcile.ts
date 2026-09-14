/**
 * Reconciliation — docs/04-DELIVERY-ENGINE.md "Reconciliation":
 * periodically compares authoritative PostgreSQL state with Redis
 * scheduling state, so a scheduling failure or a lost/rebuilt Redis never
 * strands a durable delivery. This is orchestration (queries `@relay/db`,
 * calls `@relay/redis`), not persistence or scheduling infrastructure
 * itself — CLAUDE.md assigns "reconciliation" to apps/worker explicitly.
 *
 * One `reconcileOnce()` call does two independent passes:
 *
 *  1. Sync: page through PostgreSQL `pending` deliveries due within the
 *     configured horizon and ensure each has a Redis schedule entry
 *     (`ZADD` is idempotent, so this is safe to run repeatedly — it
 *     "restores" entries that were missing and harmlessly re-touches ones
 *     that were already present).
 *  2. Stale cleanup: peek Redis's currently-ready entries (non-destructive
 *     — see `peekReadyDeliveryIds`) and remove any whose PostgreSQL
 *     status is no longer `pending`. PostgreSQL is never mutated by this
 *     pass; only the Redis coordination hint is cleared.
 *
 * Both passes are bounded (batch size × max batches, and the horizon
 * window) — see `apps/worker/src/env.ts`'s doc comments — so a single
 * call can never become an unbounded scan even against a very large
 * table, and running it on a fixed interval (see `reconciliation-loop.ts`)
 * rather than continuously prevents reconciliation storms.
 */

import type { RelayDb } from '@relay/db';
import { findDeliveryStatuses, findSchedulableDeliveries } from '@relay/db';
import type { Redis } from '@relay/redis';
import { peekReadyDeliveryIds, scheduleDeliveries, unscheduleDelivery } from '@relay/redis';

export interface ReconcileDependencies {
  db: RelayDb;
  redis: Redis;
}

export interface ReconcileOptions {
  now: Date;
  horizonMs: number;
  batchSize: number;
  maxBatchesPerRun: number;
}

export interface ReconcileResult {
  /** Deliveries found due-and-pending in PostgreSQL and synced to Redis
   * (whether or not they were actually missing — ZADD doesn't distinguish). */
  syncedCount: number;
  /** Redis ready entries removed because PostgreSQL no longer considers them pending. */
  staleRemovedCount: number;
  /** True if the sync pass stopped early because it hit `maxBatchesPerRun`
   * — there may be more due work than this run processed; the next run
   * will continue making progress since already-synced entries are
   * unaffected by the cursor restarting from the beginning. */
  truncated: boolean;
  durationMs: number;
}

export async function reconcileOnce(
  deps: ReconcileDependencies,
  options: ReconcileOptions,
): Promise<ReconcileResult> {
  const startedAt = Date.now();
  const horizon = new Date(options.now.getTime() + options.horizonMs);

  let syncedCount = 0;
  let truncated = false;
  let cursor: { nextAttemptAt: Date; id: string } | undefined;

  for (let batch = 0; batch < options.maxBatchesPerRun; batch++) {
    const rows = await findSchedulableDeliveries(deps.db, {
      horizon,
      limit: options.batchSize,
      cursor,
    });
    if (rows.length === 0) break;

    await scheduleDeliveries(
      deps.redis,
      rows.map((row) => ({ deliveryId: row.id, nextAttemptAt: row.nextAttemptAt })),
    );
    syncedCount += rows.length;

    const last = rows[rows.length - 1]!;
    cursor = { nextAttemptAt: last.nextAttemptAt, id: last.id };

    if (rows.length < options.batchSize) break; // exhausted — no more pages

    if (batch === options.maxBatchesPerRun - 1) {
      truncated = true;
    }
  }

  const readyIds = await peekReadyDeliveryIds(deps.redis, options.now, options.batchSize);
  let staleRemovedCount = 0;
  if (readyIds.length > 0) {
    const statuses = await findDeliveryStatuses(deps.db, readyIds);
    for (const id of readyIds) {
      if (statuses.get(id) !== 'pending') {
        await unscheduleDelivery(deps.redis, id);
        staleRemovedCount++;
      }
    }
  }

  return {
    syncedCount,
    staleRemovedCount,
    truncated,
    durationMs: Date.now() - startedAt,
  };
}
