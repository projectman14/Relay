/**
 * Delivery scheduling coordination — the Redis-side half of
 * docs/04-DELIVERY-ENGINE.md "Scheduler" (ADR-002). This module is the
 * only place in the codebase that issues raw Redis commands for
 * scheduling; callers use this typed API, never `client.zadd(...)`
 * directly.
 *
 * Everything here is coordination/index state, reconstructable from
 * PostgreSQL (ADR-001) — see `keys.ts`. Nothing in this module reads or
 * writes delivery status; it only ever deals in `delivery_id` +
 * `next_attempt_at`.
 */

import type { Redis } from 'ioredis';

import { SCHEDULED_DELIVERIES_KEY } from './keys.js';
import { CLAIM_READY_DELIVERIES_SCRIPT } from './lua-scripts.js';

/**
 * Milliseconds since epoch. A `double` Redis score can represent integers
 * exactly up to 2^53, far beyond any realistic timestamp, so millisecond
 * precision is used directly rather than truncating to seconds.
 */
function toScore(date: Date): number {
  return date.getTime();
}

/**
 * Adds or updates a delivery's schedule entry. Idempotent: scheduling the
 * same `deliveryId` again — whether with the same or a different
 * `nextAttemptAt` — simply updates its score; it never creates a second
 * entry (ZSET members are unique). This is what makes rescheduling and
 * repeated reconciliation runs safe to call without duplicating work.
 *
 * This does NOT change any PostgreSQL state. Redis insertion means "this
 * delivery may be ready [at this time]," never "this delivery has been
 * claimed."
 */
export async function scheduleDelivery(
  client: Redis,
  deliveryId: string,
  nextAttemptAt: Date,
): Promise<void> {
  await client.zadd(SCHEDULED_DELIVERIES_KEY, toScore(nextAttemptAt), deliveryId);
}

/**
 * Batch form of `scheduleDelivery`, issued as a single pipelined round
 * trip — used by reconciliation, which may restore many entries per run.
 * A no-op for an empty array.
 */
export async function scheduleDeliveries(
  client: Redis,
  entries: readonly { deliveryId: string; nextAttemptAt: Date }[],
): Promise<void> {
  if (entries.length === 0) return;

  const args: (string | number)[] = [];
  for (const entry of entries) {
    args.push(toScore(entry.nextAttemptAt), entry.deliveryId);
  }
  await client.zadd(SCHEDULED_DELIVERIES_KEY, ...args);
}

/**
 * Removes a delivery's schedule entry, if present. Used when a delivery
 * reaches a terminal state or is paused, so it stops showing up as a
 * candidate. A no-op if the entry doesn't exist — this is a coordination
 * hint being cleared, not an authoritative state change, so there is
 * nothing to fail.
 */
export async function unscheduleDelivery(client: Redis, deliveryId: string): Promise<void> {
  await client.zrem(SCHEDULED_DELIVERIES_KEY, deliveryId);
}

/**
 * Atomically claims (identifies and removes) up to `limit` delivery IDs
 * whose scheduled time is `<= now`. See `lua-scripts.ts` for the full
 * atomicity/authoritative-claim contract — in short: this is a
 * *coordination* claim only. The caller must still perform the
 * authoritative PostgreSQL transition before treating a returned ID as
 * owned.
 */
export async function claimReadyDeliveries(
  client: Redis,
  now: Date,
  limit: number,
): Promise<string[]> {
  const result = await client.eval(
    CLAIM_READY_DELIVERIES_SCRIPT,
    1,
    SCHEDULED_DELIVERIES_KEY,
    toScore(now),
    limit,
  );
  return result as string[];
}

/**
 * Non-destructive read of up to `limit` ready delivery IDs — unlike
 * `claimReadyDeliveries`, this does NOT remove entries. Used for
 * observation only (e.g. reconciliation's stale-entry check, which needs
 * to inspect ready entries against PostgreSQL without disturbing genuine
 * candidates). Never use this for claiming work — two callers can observe
 * the same entries here, which is fine for read-only inspection but would
 * be a correctness bug for claiming.
 */
export async function peekReadyDeliveryIds(
  client: Redis,
  now: Date,
  limit: number,
): Promise<string[]> {
  return client.zrangebyscore(SCHEDULED_DELIVERIES_KEY, '-inf', toScore(now), 'LIMIT', 0, limit);
}

/** Total scheduled entries (ready or not) — for the ready-queue-size metric. */
export async function getScheduledCount(client: Redis): Promise<number> {
  return client.zcard(SCHEDULED_DELIVERIES_KEY);
}

/** Entries whose score is `<= now` — currently-ready candidates. */
export async function getReadyCount(client: Redis, now: Date): Promise<number> {
  return client.zcount(SCHEDULED_DELIVERIES_KEY, '-inf', toScore(now));
}

/**
 * The earliest (smallest-score) scheduled entry's time, or `null` if the
 * set is empty. Used to compute scheduler lag: `now - oldestScheduledAt`
 * for the oldest still-unclaimed ready entry approximates how far behind
 * the scheduler is.
 */
export async function getOldestScheduledAt(client: Redis): Promise<Date | null> {
  const result = await client.zrange(SCHEDULED_DELIVERIES_KEY, 0, 0, 'WITHSCORES');
  if (result.length < 2) return null;
  const score = Number(result[1]);
  return new Date(score);
}
