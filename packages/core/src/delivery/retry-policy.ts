import { InvalidRetryPolicy } from './errors.js';

/**
 * Retry policy — configuration, not hard-coded worker behavior, per
 * docs/04-DELIVERY-ENGINE.md "Backoff": "The policy is configuration, not
 * hard-coded worker behavior."
 *
 * `backoffScheduleMs[i]` is the base delay before attempt `i + 2` (i.e.
 * the delay applied after attempt `i + 1` fails) — see `nextRetryAt`.
 * `maxAttempts` bounds total attempts; once reached, the delivery is DEAD
 * rather than retried again.
 */
export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly backoffScheduleMs: readonly number[];
  /** Symmetric jitter ratio applied to the backoff base, e.g. 0.2 = ±20%. */
  readonly jitterRatio: number;
  /** Upper bound for both computed backoff and honored `Retry-After`. */
  readonly maxRetryAfterMs: number;
}

/**
 * docs/04-DELIVERY-ENGINE.md "Backoff": "Initial policy target: 5s, 30s,
 * 2m, 10m, 30m, 2h, 6h, 12h" — 8 steps, matching "~8 attempts / 24h".
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 8,
  backoffScheduleMs: [
    5_000, // 5s
    30_000, // 30s
    120_000, // 2m
    600_000, // 10m
    1_800_000, // 30m
    7_200_000, // 2h
    21_600_000, // 6h
    43_200_000, // 12h
  ],
  jitterRatio: 0.2,
  maxRetryAfterMs: 43_200_000, // 12h — same ceiling as the largest backoff step
};

export function validateRetryPolicy(policy: RetryPolicy): void {
  if (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
    throw new InvalidRetryPolicy('maxAttempts must be a positive integer');
  }
  if (policy.backoffScheduleMs.length === 0) {
    throw new InvalidRetryPolicy('backoffScheduleMs must not be empty');
  }
  if (policy.backoffScheduleMs.some((ms) => !Number.isFinite(ms) || ms < 0)) {
    throw new InvalidRetryPolicy('backoffScheduleMs entries must be non-negative finite numbers');
  }
  if (policy.jitterRatio < 0 || policy.jitterRatio > 1) {
    throw new InvalidRetryPolicy('jitterRatio must be between 0 and 1');
  }
  if (!Number.isFinite(policy.maxRetryAfterMs) || policy.maxRetryAfterMs < 0) {
    throw new InvalidRetryPolicy('maxRetryAfterMs must be a non-negative finite number');
  }
}

/**
 * Symmetric jitter: `baseMs * (1 ± jitterRatio)`, uniformly distributed.
 * `random` defaults to `Math.random` but is injectable for deterministic
 * tests — never called with a fixed value internally, so tests control it
 * explicitly rather than relying on real randomness.
 */
export function applyJitter(
  baseMs: number,
  jitterRatio: number,
  random: () => number = Math.random,
): number {
  const jitterFactor = 1 + jitterRatio * (2 * random() - 1);
  return Math.max(0, Math.round(baseMs * jitterFactor));
}

/**
 * Base backoff (pre-jitter) for the delay following a given attempt
 * number. `attemptNumber` is 1-based and refers to the attempt that just
 * completed (failed) — e.g. after attempt 1 fails, the delay before
 * attempt 2 is `backoffScheduleMs[0]`. Attempt numbers beyond the
 * schedule's length clamp to the last (largest) step.
 */
export function computeBackoffMs(attemptNumber: number, policy: RetryPolicy): number {
  const index = Math.min(attemptNumber - 1, policy.backoffScheduleMs.length - 1);
  const base = policy.backoffScheduleMs[Math.max(index, 0)];
  return base ?? 0;
}

export interface NextRetryAtInput {
  /** The attempt number that just completed (failed) — 1-based. */
  attemptNumber: number;
  now: Date;
  policy: RetryPolicy;
  /**
   * A pre-parsed, already-bounded `Retry-After` delay in ms (see
   * `parseRetryAfter`), or `null`/`undefined` if none was provided/valid.
   * When present, it is honored directly (still re-clamped to
   * `policy.maxRetryAfterMs` as a defensive bound) instead of the
   * computed backoff — the destination's explicit request takes
   * precedence, but the policy's bound remains authoritative.
   */
  retryAfterMs?: number | null;
  random?: () => number;
}

/**
 * Computes the absolute time of the next retry attempt. Pure: `now` is
 * passed in explicitly rather than read from the system clock, and
 * randomness (for jitter) is injectable — see docs/07-TESTING.md
 * "jitter bounds" / "clock/time calculations".
 */
export function nextRetryAt(input: NextRetryAtInput): Date {
  const { attemptNumber, now, policy, retryAfterMs, random } = input;
  validateRetryPolicy(policy);

  if (retryAfterMs != null) {
    const bounded = Math.min(Math.max(retryAfterMs, 0), policy.maxRetryAfterMs);
    return new Date(now.getTime() + bounded);
  }

  const base = computeBackoffMs(attemptNumber, policy);
  const jittered = Math.min(applyJitter(base, policy.jitterRatio, random), policy.maxRetryAfterMs);
  return new Date(now.getTime() + jittered);
}
