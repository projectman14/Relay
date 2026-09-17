import { DEFAULT_CIRCUIT_BREAKER_POLICY, DEFAULT_LEASE_DURATION_MS } from '@relay/core';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),

  /**
   * Reconciliation config. docs/04-DELIVERY-ENGINE.md documents *that* a
   * reconciler must exist but not its exact interval/horizon/batch size —
   * these are reasonable development defaults, not production-critical
   * values mandated by the architecture. See
   * apps/worker/src/reconciliation/reconcile.ts for the invariant they
   * protect (every pending delivery must eventually become schedulable).
   */
  RECONCILIATION_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  /** How far into the future reconciliation proactively schedules due
   * work — bounds each run's PostgreSQL query instead of pulling in every
   * pending delivery regardless of how far out it's due. */
  RECONCILIATION_HORIZON_MS: z.coerce.number().int().positive().default(300_000),
  RECONCILIATION_BATCH_SIZE: z.coerce.number().int().positive().default(500),
  /** Safety bound on pages processed per reconciliation run, so one run
   * can never turn into an unbounded loop against PostgreSQL. */
  RECONCILIATION_MAX_BATCHES_PER_RUN: z.coerce.number().int().positive().default(20),

  METRICS_PORT: z.coerce.number().int().positive().default(9091),

  /** Graceful shutdown (docs/11-OPERATIONS.md "Graceful shutdown"): how
   * long SIGTERM/SIGINT waits for in-flight deliveries to finish
   * naturally before falling back to the existing force-stop path (which
   * leaves anything still running for the lease reaper to recover). Set
   * comfortably above `HTTP_TOTAL_TIMEOUT_MS` below, since a single
   * legitimate execution can itself take that long — this bounds how
   * many concurrently in-flight executions the process waits for, not
   * any one execution's own timeout. */
  WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),

  /**
   * Claim/lease config. docs/04-DELIVERY-ENGINE.md documents the claim
   * and lease-recovery *mechanism* but not these specific
   * durations/intervals — reasonable development defaults, not
   * architecture-mandated values. See apps/worker/src/claim/ and
   * apps/worker/src/reaper/.
   */
  /** How long a claimed delivery's lease lasts before it's eligible for
   * recovery if not renewed. Reuses `@relay/core`'s existing default
   * rather than duplicating the value. */
  LEASE_DURATION_MS: z.coerce.number().int().positive().default(DEFAULT_LEASE_DURATION_MS),
  /** How often an owned lease is renewed — well under LEASE_DURATION_MS
   * so a single missed renewal tick doesn't risk losing the lease. */
  LEASE_RENEWAL_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
  /** How often the claim loop asks Redis for ready candidates. */
  CLAIM_INTERVAL_MS: z.coerce.number().int().positive().default(1_000),
  /** Max candidates requested from Redis per claim loop tick. */
  CLAIM_BATCH_SIZE: z.coerce.number().int().positive().default(10),
  /** How often the expired-lease reaper runs. */
  LEASE_REAPER_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
  /** Max leases recovered per reaper tick — bounds each run against
   * PostgreSQL regardless of how many leases have expired. */
  LEASE_REAPER_BATCH_SIZE: z.coerce.number().int().positive().default(200),

  /**
   * Outbound HTTP delivery config. docs/04-DELIVERY-ENGINE.md requires
   * bounded execution but does not specify exact timeout/body-size
   * values — reasonable development defaults, not architecture-mandated.
   * See apps/worker/src/execution/http-client.ts for what each timeout
   * phase actually bounds.
   */
  /** Bounds DNS + connect + TLS + request send + time-to-first-byte. */
  HTTP_RESPONSE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  /** Bounds the entire HTTP execution, including reading the (bounded)
   * response body — well above LEASE_DURATION_MS so a slow-but-live
   * destination doesn't routinely lose its lease mid-request. */
  HTTP_TOTAL_TIMEOUT_MS: z.coerce.number().int().positive().default(25_000),
  /** Hard cap on captured response body bytes. Must not exceed the
   * `attempts.response_body` CHECK constraint's bound (64 KiB) —
   * enforced defensively in code regardless of this value. */
  HTTP_MAX_RESPONSE_BODY_BYTES: z.coerce.number().int().positive().default(65_536),

  /**
   * Destination isolation config (ADR-005, ADR-009): distributed
   * concurrency, rate limiting, and circuit-breaker coordination in
   * Redis. docs/04-DELIVERY-ENGINE.md establishes *that* each destination
   * has its own budget/circuit but not these specific
   * durations/multipliers — reasonable development defaults, not
   * architecture-mandated values. See
   * apps/worker/src/execution/destination-admission.ts.
   */
  /** How long a concurrency slot is held before it's considered
   * abandoned (crashed worker) and pruned. Must comfortably exceed
   * HTTP_TOTAL_TIMEOUT_MS — the slot must outlive the bounded HTTP call
   * it covers. */
  DESTINATION_CONCURRENCY_SLOT_LEASE_MS: z.coerce.number().int().positive().default(30_000),
  /** Bucket size multiplier for the token-bucket rate limiter: capacity =
   * rate_limit_rps * this. 1 means "burst up to 1 second's worth of
   * tokens, then sustained at rate_limit_rps" — see
   * apps/worker/src/execution/destination-admission.ts and
   * packages/redis/src/destination-rate-limiter.ts for the exact
   * semantics this multiplies. */
  RATE_LIMIT_BURST_MULTIPLIER: z.coerce.number().positive().default(1),
  /** Housekeeping TTL for an idle destination's rate-limit bucket —
   * expiry is harmless (a fresh bucket starts full), this just avoids
   * keeping Redis state for destinations no longer receiving traffic. */
  RATE_LIMIT_BUCKET_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  /** Consecutive retryable-failure threshold before a destination's
   * circuit opens. Reuses `@relay/core`'s existing default rather than
   * duplicating the value (see `DEFAULT_CIRCUIT_BREAKER_POLICY`). */
  CIRCUIT_FAILURE_THRESHOLD: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_CIRCUIT_BREAKER_POLICY.failureThreshold),
  /** How long an open circuit waits before allowing a half-open probe. */
  CIRCUIT_COOLDOWN_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_CIRCUIT_BREAKER_POLICY.cooldownMs),
  /** How long a granted half-open probe lock is held before a crashed
   * prober's lock is considered abandoned. Must comfortably exceed
   * HTTP_TOTAL_TIMEOUT_MS, same reasoning as the concurrency slot lease. */
  CIRCUIT_PROBE_LEASE_MS: z.coerce.number().int().positive().default(30_000),
  /** Housekeeping TTL for a destination's circuit HASH. */
  CIRCUIT_STATE_TTL_SECONDS: z.coerce.number().int().positive().default(604_800), // 7 days
  /**
   * Bounded reschedule delay for admission rejections that have no
   * precise "try again at" signal of their own (concurrency full; a
   * half-open probe already in flight). Rate-limit rejections instead use
   * the limiter's own computed `retryAfterMs`; circuit-open rejections
   * use the cooldown's remaining time — both are more precise than this
   * constant. Deliberately short: bounded, not a hot loop, but no worse
   * than the claim loop's own polling interval order of magnitude.
   */
  DESTINATION_ADMISSION_RETRY_DELAY_MS: z.coerce.number().int().positive().default(2_000),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid worker environment configuration:\n${issues}`);
  }
  return result.data;
}
