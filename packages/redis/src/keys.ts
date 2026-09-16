/**
 * Redis key naming. Centralized so the coordination layer never scatters
 * raw key strings — see docs/04-DELIVERY-ENGINE.md "Scheduler".
 */

/**
 * Sorted set of schedulable deliveries. Member: `delivery_id`. Score:
 * `next_attempt_at` as milliseconds since the Unix epoch (see
 * `scheduler.ts`'s `toScore`).
 *
 * This is coordination/index state, not the source of truth (ADR-001,
 * ADR-002): it is fully reconstructable from PostgreSQL's `deliveries`
 * table and must never be treated as proof that a delivery is actually
 * executable.
 */
export const SCHEDULED_DELIVERIES_KEY = 'relay:scheduled';

/**
 * Per-destination coordination state — docs/04-DELIVERY-ENGINE.md
 * "Destination concurrency" / "Rate limiting" / "Circuit breaker" (ADR-005
 * destination isolation, ADR-009 distributed destination admission). All
 * of it is rebuildable coordination state, never the source of truth for
 * a delivery's own status (ADR-001) — a Redis outage degrades admission
 * behavior (see `destination-circuit.ts` etc.'s fail-closed policy) but
 * never corrupts a delivery's durable PostgreSQL state.
 *
 * `relay:destination:{id}:*` — deliberately namespaced under a different
 * top-level segment than `relay:scheduled` so per-destination keys can
 * never collide with the scheduler's single global key.
 */

/** ZSET of currently-held concurrency slot tokens for one destination.
 * Member: an opaque per-acquisition token. Score: the slot's expiry time
 * (ms since epoch) — a slot the holder never explicitly releases (e.g. a
 * crashed worker) is pruned lazily by the next `acquire` call for that
 * destination, never left to leak the counter permanently. */
export function destinationConcurrencyKey(destinationId: string): string {
  return `relay:destination:${destinationId}:concurrency`;
}

/** HASH holding one destination's token-bucket rate limiter state
 * (`tokens`, `ts`). Self-expiring (see `destination-rate-limiter.ts`) so
 * an idle destination's bucket doesn't persist forever — it simply starts
 * full again next time, standard token-bucket behavior. */
export function destinationRateLimitKey(destinationId: string): string {
  return `relay:destination:${destinationId}:ratelimit`;
}

/** HASH holding one destination's circuit-breaker state (`state`,
 * `opened_at`, `failures`). */
export function destinationCircuitKey(destinationId: string): string {
  return `relay:destination:${destinationId}:circuit`;
}

/** STRING lock, present only while a half-open probe is in flight for
 * this destination. Value: the probe holder's opaque token. Expires via
 * `PX` so a worker that crashes mid-probe never leaves the circuit stuck
 * in `half_open` with no one able to probe again. */
export function destinationCircuitProbeKey(destinationId: string): string {
  return `relay:destination:${destinationId}:circuit:probe`;
}

/**
 * HASH holding a management-API-authentication rate-limit bucket
 * (ADR-011) — the same token-bucket mechanics as
 * `destinationRateLimitKey`, reused under a distinct namespace so the two
 * can never collide. `identifier` is a caller-derived dimension (e.g.
 * `ip:<clientIp>` or `prefix:<keyPrefix>`) — never the raw presented
 * credential or its full hash.
 */
export function authRateLimitKey(identifier: string): string {
  return `relay:auth:ratelimit:${identifier}`;
}

/**
 * The single Redis pub/sub channel every delivery lifecycle notification
 * is published to (ADR-012). One global channel, not one per project:
 * the broadcaster (one process-wide subscriber connection per API
 * instance — see `event-subscriber.ts`) filters by the envelope's
 * `projectId` in-process rather than subscribing to a dynamic,
 * client-influenced set of channels. This keeps subscription count O(1)
 * regardless of how many projects or connections exist, and means a
 * client can never cause the server to SUBSCRIBE/UNSUBSCRIBE to arbitrary
 * channel names — there is exactly one channel name, and it is never
 * derived from client input.
 *
 * This is coordination/notification state only (ADR-002): nothing
 * published here is ever read back to make a correctness decision, and
 * losing a message (no subscriber, Redis restart, a slow consumer) is an
 * accepted, documented property of a live notification channel, not a
 * durability bug.
 */
export const DELIVERY_EVENTS_CHANNEL = 'relay:events';
