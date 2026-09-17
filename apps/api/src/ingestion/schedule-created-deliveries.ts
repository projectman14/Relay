/**
 * The "schedule, but never let it matter" boundary for ingestion's
 * post-commit Redis scheduling step (docs/02-ARCHITECTURE.md "Ingest
 * path"). Mirrors `../ws/publish-delivery-event.ts`'s "publish, but
 * never let it matter" shape for the same reason: the ingest response's
 * latency and success must never depend on Redis
 * (docs/02-ARCHITECTURE.md "If Redis is unavailable after commit, the
 * provider still receives success because the durable work exists in
 * PostgreSQL").
 *
 * Always called AFTER the ingestion transaction has already committed
 * (the route only reaches this call with `outcome.kind === 'created'`,
 * which `ingestWebhook`/`ingestEvent` only ever return once
 * `db.transaction(...)` has resolved) — never before. PostgreSQL already
 * holds the authoritative `next_attempt_at` for every newly-created
 * delivery; if this call fails or is never reached (process crash
 * between commit and here), `apps/worker/src/reconciliation/
 * reconcile.ts`'s normal periodic sync pass restores the missing Redis
 * entry on its own interval — this is a fast path in front of that
 * existing backstop, not a replacement for it.
 *
 * Uses `@relay/redis`'s existing `scheduleDeliveries` (the same batched,
 * idempotent ZADD reconciliation itself calls) — scheduling the same
 * delivery ID twice (once here, once later by reconciliation) only ever
 * updates one ZSET member's score, never creates a duplicate entry.
 */

import { scheduleDeliveries, type Redis } from '@relay/redis';

import type { IngestMetrics } from '../metrics.js';

export interface ScheduleWarnLogger {
  warn(obj: unknown, msg?: string): void;
}

export async function scheduleCreatedDeliveriesBestEffort(
  redis: Redis,
  entries: readonly { deliveryId: string; nextAttemptAt: Date }[],
  metrics: IngestMetrics,
  logger: ScheduleWarnLogger,
): Promise<void> {
  if (entries.length === 0) return;

  try {
    await scheduleDeliveries(redis, entries);
  } catch (error) {
    metrics.scheduleFailuresTotal.inc();
    logger.warn(
      { err: error, deliveryCount: entries.length },
      'failed to schedule newly-ingested deliveries into Redis — PostgreSQL already holds them durably; reconciliation will recover the missing entries',
    );
  }
}
