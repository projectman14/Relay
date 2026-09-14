/**
 * Pure destination circuit-breaker state machine — docs/04-DELIVERY-ENGINE.md
 * "Circuit breaker":
 *
 *   CLOSED --(failure threshold)--> OPEN --(cooldown)--> HALF_OPEN
 *     HALF_OPEN --(success)--> CLOSED
 *     HALF_OPEN --(failure)--> OPEN
 *
 * This module only decides state transitions. It does not track failure
 * counts, does not own timers, and does not coordinate which worker gets
 * to run the half-open probe across processes — those are Redis/worker
 * concerns (ADR-005 destination isolation) that consume this pure logic,
 * not implemented in this PR. Failure counting in particular is
 * distributed state (multiple workers hitting the same destination), so
 * `recordFailure` takes the current consecutive-failure count as an input
 * rather than maintaining it internally.
 */

import { InvalidCircuitTransition } from './errors.js';

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerSnapshot {
  readonly state: CircuitState;
  readonly openedAt: Date | null;
}

export interface CircuitBreakerPolicy {
  /** Consecutive failures (while closed) required to open the circuit. */
  readonly failureThreshold: number;
  /** How long the circuit stays open before allowing a half-open probe. */
  readonly cooldownMs: number;
}

export const DEFAULT_CIRCUIT_BREAKER_POLICY: CircuitBreakerPolicy = {
  failureThreshold: 5,
  cooldownMs: 60_000,
};

export const CLOSED_CIRCUIT: CircuitBreakerSnapshot = { state: 'closed', openedAt: null };

/**
 * Records a failed execution. Only meaningful while `closed` (may or may
 * not open, depending on `consecutiveFailures` vs. the policy threshold)
 * or `half_open` (a failed probe always reopens the circuit). Calling
 * this while `open` is a caller bug — no execution should have occurred
 * for a circuit that is already open — and throws.
 */
export function recordCircuitFailure(
  snapshot: CircuitBreakerSnapshot,
  policy: CircuitBreakerPolicy,
  input: { now: Date; consecutiveFailures: number },
): CircuitBreakerSnapshot {
  switch (snapshot.state) {
    case 'closed':
      if (input.consecutiveFailures >= policy.failureThreshold) {
        return { state: 'open', openedAt: input.now };
      }
      return snapshot;

    case 'half_open':
      // A failed half-open probe reopens the circuit.
      return { state: 'open', openedAt: input.now };

    case 'open':
      throw new InvalidCircuitTransition(
        'cannot record a failure while the circuit is open — no execution should occur while open',
      );
  }
}

/**
 * Records a successful execution. Only meaningful while `half_open` (a
 * successful probe closes the circuit) or `closed` (no-op). Calling this
 * while `open` is a caller bug and throws, for the same reason as
 * `recordCircuitFailure`.
 */
export function recordCircuitSuccess(snapshot: CircuitBreakerSnapshot): CircuitBreakerSnapshot {
  switch (snapshot.state) {
    case 'half_open':
      return CLOSED_CIRCUIT;

    case 'closed':
      return snapshot;

    case 'open':
      throw new InvalidCircuitTransition(
        'cannot record a success while the circuit is open — no execution should occur while open',
      );
  }
}

/**
 * OPEN → HALF_OPEN once the cooldown has elapsed. A no-op for `closed`
 * and `half_open` (idempotent to call on every scheduling pass). Never
 * throws — this is a time-driven check, not an execution-result event.
 */
export function evaluateCircuitCooldown(
  snapshot: CircuitBreakerSnapshot,
  policy: CircuitBreakerPolicy,
  now: Date,
): CircuitBreakerSnapshot {
  if (snapshot.state !== 'open' || snapshot.openedAt == null) {
    return snapshot;
  }

  const elapsedMs = now.getTime() - snapshot.openedAt.getTime();
  if (elapsedMs >= policy.cooldownMs) {
    return { state: 'half_open', openedAt: snapshot.openedAt };
  }

  return snapshot;
}
