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
