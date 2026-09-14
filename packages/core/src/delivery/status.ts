/**
 * Delivery status — see docs/04-DELIVERY-ENGINE.md "State machine" and
 * docs/03-DATA-MODEL.md "deliveries" (Statuses).
 *
 * This intentionally duplicates the string values of the `deliveries.status`
 * column in `@relay/db` rather than importing them: packages/core must stay
 * independent of PostgreSQL/Drizzle (see CLAUDE.md "Architecture
 * boundaries"), and domain concepts are kept conceptually separate from
 * persistence models even where the vocabulary matches.
 */
export type DeliveryStatus = 'pending' | 'in_flight' | 'succeeded' | 'failed' | 'dead' | 'paused';

const TERMINAL_STATUSES: ReadonlySet<DeliveryStatus> = new Set(['succeeded', 'failed', 'dead']);

/**
 * A terminal delivery never automatically transitions again (invariant:
 * "A DEAD delivery cannot be automatically retried" and the equivalent for
 * SUCCEEDED/FAILED).
 */
export function isTerminalStatus(status: DeliveryStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
 * Only `pending` deliveries are candidates for the scheduler's claim query
 * (subject also to `next_attempt_at <= now`, which is a query-time/DB
 * concern, not encoded here).
 */
export function isSchedulableStatus(status: DeliveryStatus): boolean {
  return status === 'pending';
}
