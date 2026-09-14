/**
 * Delivery state transitions — the single place `DeliverySnapshot.status`
 * (and its associated fields) may change. Callers must go through these
 * functions rather than mutating a snapshot's `status` directly; every
 * function validates its precondition and throws `InvalidDeliveryTransition`
 * if it doesn't hold, so invalid transitions fail explicitly rather than
 * silently corrupting state.
 *
 * See docs/04-DELIVERY-ENGINE.md "State machine", "Lease lifecycle",
 * "Attempt lifecycle", and "Result classification".
 */

import type { DeliveryOutcome } from './classification.js';
import { InvalidDeliveryTransition } from './errors.js';
import { nextRetryAt, type RetryPolicy } from './retry-policy.js';
import type { DeliverySnapshot } from './snapshot.js';

/** docs/11-OPERATIONS.md / docs/04-DELIVERY-ENGINE.md don't name a default
 * lease duration; 30s is a reasonable starting point for a bounded HTTP
 * attempt plus overhead. Callers (the worker) may override per call. */
export const DEFAULT_LEASE_DURATION_MS = 30_000;

/**
 * The initial state of a freshly created delivery (one event × destination
 * pair), per docs/02-ARCHITECTURE.md "Ingest path": the event and its
 * intended deliveries are created together, and the delivery state diagram
 * (docs/04-DELIVERY-ENGINE.md) starts every delivery at PENDING. It is
 * immediately schedulable (`nextAttemptAt = now`) — nothing about creation
 * itself warrants a delay.
 */
export function createPendingDelivery(input: { now: Date }): DeliverySnapshot {
  return {
    status: 'pending',
    attemptCount: 0,
    nextAttemptAt: input.now,
    leaseExpiresAt: null,
    leaseOwner: null,
    completedAt: null,
  };
}

/**
 * PENDING → IN_FLIGHT: the durable lease acquisition described in
 * docs/04-DELIVERY-ENGINE.md "Authoritative claim".
 *
 * This function represents the domain-level effect of a successful
 * conditional claim (the actual conditional `UPDATE ... WHERE status =
 * 'pending' AND next_attempt_at <= now()` is a `@relay/db` concern, not
 * implemented here). Claiming does NOT consume an attempt — `attemptCount`
 * is unchanged. Only `recordAttemptResult` (an actual HTTP execution)
 * consumes an attempt.
 */
export function claimDelivery(
  snapshot: DeliverySnapshot,
  input: { now: Date; leaseOwner: string; leaseDurationMs?: number },
): DeliverySnapshot {
  if (snapshot.status !== 'pending') {
    throw new InvalidDeliveryTransition(
      `cannot claim a delivery with status "${snapshot.status}" (expected "pending")`,
    );
  }
  if (snapshot.nextAttemptAt != null && snapshot.nextAttemptAt.getTime() > input.now.getTime()) {
    throw new InvalidDeliveryTransition('cannot claim a delivery before its next_attempt_at');
  }
  if (input.leaseOwner === '') {
    throw new InvalidDeliveryTransition('leaseOwner must be non-empty');
  }

  const leaseDurationMs = input.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;

  return {
    ...snapshot,
    status: 'in_flight',
    leaseOwner: input.leaseOwner,
    leaseExpiresAt: new Date(input.now.getTime() + leaseDurationMs),
  };
}

/**
 * IN_FLIGHT → PENDING, triggered by lease expiry (the worker that claimed
 * the delivery crashed or otherwise stopped renewing its lease).
 *
 * Critical invariant (docs/04-DELIVERY-ENGINE.md "Lease lifecycle": "Lease
 * expiry is not itself an HTTP failure"): `attemptCount` is NOT
 * incremented here. A lease acquisition alone never counted as an
 * attempt, so losing it doesn't consume one either — no HTTP execution
 * happened. The delivery becomes immediately schedulable again
 * (`nextAttemptAt = now`) since no backoff is warranted for a crash.
 */
export function expireLease(snapshot: DeliverySnapshot, input: { now: Date }): DeliverySnapshot {
  if (snapshot.status !== 'in_flight') {
    throw new InvalidDeliveryTransition(
      `cannot expire the lease of a delivery with status "${snapshot.status}" (expected "in_flight")`,
    );
  }

  return {
    ...snapshot,
    status: 'pending',
    nextAttemptAt: input.now,
    leaseOwner: null,
    leaseExpiresAt: null,
  };
}

/**
 * IN_FLIGHT → SUCCEEDED / FAILED / PENDING / DEAD, driven by the
 * classified result of an actual outbound HTTP execution
 * (`classifyDeliveryResult`). This is the ONLY transition that increments
 * `attemptCount` — it is called once per real attempt, never per claim.
 *
 * - success → SUCCEEDED, terminal.
 * - terminal_failure → FAILED, terminal, no further retries.
 * - retryable_failure with attempts remaining → PENDING, scheduled via
 *   `nextRetryAt`.
 * - retryable_failure with attempts exhausted → DEAD, terminal, no further
 *   retries (docs/04-DELIVERY-ENGINE.md "Exhaustion").
 */
export function recordAttemptResult(
  snapshot: DeliverySnapshot,
  input: {
    outcome: DeliveryOutcome;
    now: Date;
    retryPolicy: RetryPolicy;
    retryAfterMs?: number | null;
    random?: () => number;
  },
): DeliverySnapshot {
  if (snapshot.status !== 'in_flight') {
    throw new InvalidDeliveryTransition(
      `cannot record an attempt result for a delivery with status "${snapshot.status}" (expected "in_flight")`,
    );
  }

  const attemptCount = snapshot.attemptCount + 1;
  const cleared = {
    ...snapshot,
    attemptCount,
    leaseOwner: null,
    leaseExpiresAt: null,
  };

  switch (input.outcome.kind) {
    case 'success':
      return {
        ...cleared,
        status: 'succeeded',
        completedAt: input.now,
        nextAttemptAt: null,
      };

    case 'terminal_failure':
      return {
        ...cleared,
        status: 'failed',
        completedAt: input.now,
        nextAttemptAt: null,
      };

    case 'retryable_failure': {
      if (attemptCount >= input.retryPolicy.maxAttempts) {
        return {
          ...cleared,
          status: 'dead',
          completedAt: input.now,
          nextAttemptAt: null,
        };
      }

      return {
        ...cleared,
        status: 'pending',
        nextAttemptAt: nextRetryAt({
          attemptNumber: attemptCount,
          now: input.now,
          policy: input.retryPolicy,
          retryAfterMs: input.retryAfterMs,
          random: input.random,
        }),
      };
    }
  }
}

/**
 * PENDING → PAUSED, when the destination's circuit breaker is open (see
 * `circuit-breaker.ts` and docs/04-DELIVERY-ENGINE.md "Circuit breaker").
 * This is a delivery-level reflection of destination-level circuit state,
 * not the circuit breaker's own state machine.
 */
export function pauseForCircuitOpen(
  snapshot: DeliverySnapshot,
  _input: { now: Date },
): DeliverySnapshot {
  if (snapshot.status !== 'pending') {
    throw new InvalidDeliveryTransition(
      `cannot pause a delivery with status "${snapshot.status}" (expected "pending")`,
    );
  }

  return { ...snapshot, status: 'paused' };
}

/**
 * PAUSED → PENDING, when the destination's circuit becomes available
 * again (half-open/closed). The delivery becomes immediately schedulable.
 */
export function resumeFromPause(
  snapshot: DeliverySnapshot,
  input: { now: Date },
): DeliverySnapshot {
  if (snapshot.status !== 'paused') {
    throw new InvalidDeliveryTransition(
      `cannot resume a delivery with status "${snapshot.status}" (expected "paused")`,
    );
  }

  return { ...snapshot, status: 'pending', nextAttemptAt: input.now };
}
