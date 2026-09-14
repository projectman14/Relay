import type { DeliveryStatus } from './status.js';

/**
 * The subset of a delivery's state relevant to the pure state machine.
 * Deliberately minimal and independent of the `@relay/db` row shape (no
 * `id`/`eventId`/`destinationId`/`replayedFrom`) — those are persistence
 * correlation concerns for the caller, not inputs the transition logic
 * needs. See docs/03-DATA-MODEL.md "deliveries".
 */
export interface DeliverySnapshot {
  readonly status: DeliveryStatus;
  readonly attemptCount: number;
  readonly nextAttemptAt: Date | null;
  readonly leaseExpiresAt: Date | null;
  readonly leaseOwner: string | null;
  readonly completedAt: Date | null;
}
