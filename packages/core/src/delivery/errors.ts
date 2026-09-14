/**
 * Domain errors for the delivery state machine. Kept deliberately small —
 * each represents a distinct class of programming/precondition error that
 * callers should handle differently, not a catch-all per function.
 */

/**
 * Thrown when a delivery/lease transition is attempted from a status (or
 * with metadata) that does not satisfy that transition's precondition —
 * e.g. claiming a delivery that is not `pending`, or recording an attempt
 * result for a delivery that is not `in_flight`. This is how the domain
 * refuses `delivery.status = ...`-style arbitrary mutation: every
 * transition is validated centrally in `transitions.ts`.
 */
export class InvalidDeliveryTransition extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidDeliveryTransition';
  }
}

/**
 * Thrown when a circuit breaker transition is attempted from a state that
 * does not satisfy that transition's precondition — e.g. recording an
 * execution result while the circuit is `open` (no execution should occur
 * while open; that would be a bug in the caller, not a normal outcome).
 */
export class InvalidCircuitTransition extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidCircuitTransition';
  }
}

/**
 * Thrown when a `RetryPolicy` is structurally invalid (e.g. an empty
 * backoff schedule, a non-positive `maxAttempts`, an out-of-range jitter
 * ratio). Configuration should fail fast rather than silently producing
 * nonsensical scheduling decisions.
 */
export class InvalidRetryPolicy extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRetryPolicy';
  }
}
