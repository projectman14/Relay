/**
 * Distributed per-destination concurrency limiting — docs/04-DELIVERY-ENGINE.md
 * "Destination concurrency" (ADR-005). `destinations.max_concurrency` must
 * hold globally across the entire worker fleet, not per-process, so an
 * in-memory semaphore is insufficient (two workers each allowing 5
 * in-flight requests would let a `max_concurrency = 5` destination run
 * 10). Coordination lives here in Redis; PostgreSQL remains the source of
 * truth for delivery state (ADR-001) — this module never reads or writes
 * a delivery row.
 */

import type { Redis } from 'ioredis';

import { CONCURRENCY_ACQUIRE_SCRIPT } from './lua-scripts.js';
import { destinationConcurrencyKey } from './keys.js';

export interface AcquireDestinationSlotInput {
  destinationId: string;
  /** `destinations.max_concurrency`. */
  limit: number;
  /** Opaque, unique per acquisition attempt (e.g. `${workerId}:${deliveryId}`) —
   * identifies this slot for `releaseDestinationSlot`. */
  token: string;
  now: Date;
  /** How long a slot is held before it's considered abandoned (a crashed
   * worker never released it) and pruned on the next acquire call for
   * this destination. Callers should set this comfortably above the
   * bounded HTTP execution time the slot covers. */
  leaseMs: number;
}

/**
 * Attempts to claim one of a destination's concurrency slots. See
 * `CONCURRENCY_ACQUIRE_SCRIPT` for the atomicity/crash-recovery contract.
 * Returns `true` if acquired — the caller now holds the slot until it
 * calls `releaseDestinationSlot` (or the lease expires).
 */
export async function acquireDestinationSlot(
  client: Redis,
  input: AcquireDestinationSlotInput,
): Promise<boolean> {
  const result = await client.eval(
    CONCURRENCY_ACQUIRE_SCRIPT,
    1,
    destinationConcurrencyKey(input.destinationId),
    input.now.getTime(),
    input.limit,
    input.token,
    input.leaseMs,
  );
  return result === 1;
}

/**
 * Releases a previously-acquired slot. A no-op if the token is already
 * absent (already released, or its lease already expired) — releasing
 * twice, or releasing a slot whose lease has already been reclaimed, is
 * always safe.
 */
export async function releaseDestinationSlot(
  client: Redis,
  destinationId: string,
  token: string,
): Promise<void> {
  await client.zrem(destinationConcurrencyKey(destinationId), token);
}

/** Current held-slot count for a destination, after pruning expired
 * entries — for observability/debugging, not on any correctness path. */
export async function getDestinationSlotCount(
  client: Redis,
  destinationId: string,
): Promise<number> {
  const key = destinationConcurrencyKey(destinationId);
  await client.zremrangebyscore(key, '-inf', Date.now());
  return client.zcard(key);
}
