/**
 * Distributed per-destination rate limiting — docs/04-DELIVERY-ENGINE.md
 * "Rate limiting" (ADR-005). A token bucket, coordinated in Redis so the
 * limit holds across the whole worker fleet rather than per-process.
 *
 * `rate_limit_rps = R` means: sustained throughput of ~R requests/sec,
 * with a burst allowance up to the bucket's capacity — see
 * `admitDestinationRateLimit`'s `burstCapacity` parameter. This module
 * does not decide the burst policy itself (that's `apps/worker`
 * config — see `RATE_LIMIT_BURST_MULTIPLIER`); it only implements the
 * bucket mechanics for whatever `rate`/`capacity` it's given.
 *
 * `destinations.rate_limit_rps` is nullable (see `packages/db/src/schema.ts`);
 * `null` means "no rate limit configured" — callers should skip calling
 * this module entirely in that case rather than passing a sentinel rate,
 * so an unconfigured destination never touches Redis for this.
 */

import type { Redis } from 'ioredis';

import { destinationRateLimitKey } from './keys.js';
import { RATE_LIMIT_ADMIT_SCRIPT } from './lua-scripts.js';

export interface AdmitDestinationRateLimitInput {
  destinationId: string;
  /** `destinations.rate_limit_rps` — must be a positive number; callers
   * must not call this for a `null`/unset rate (see module doc). */
  ratePerSecond: number;
  /** Bucket size — the maximum burst above the sustained rate. */
  burstCapacity: number;
  now: Date;
  /** Housekeeping TTL (seconds) refreshed on every admitted/rejected
   * call, so an actively-used bucket is never evicted mid-use; an idle
   * destination's bucket simply expires and starts full again later. */
  bucketTtlSeconds: number;
}

export interface RateLimitAdmission {
  allowed: boolean;
  /** Exact wait (ms) until at least one token would be available,
   * computed from the real deficit — `0` when `allowed` is `true`. */
  retryAfterMs: number;
}

export async function admitDestinationRateLimit(
  client: Redis,
  input: AdmitDestinationRateLimitInput,
): Promise<RateLimitAdmission> {
  const result = (await client.eval(
    RATE_LIMIT_ADMIT_SCRIPT,
    1,
    destinationRateLimitKey(input.destinationId),
    input.now.getTime(),
    input.ratePerSecond,
    input.burstCapacity,
    input.bucketTtlSeconds,
  )) as [number, number];

  return { allowed: result[0] === 1, retryAfterMs: result[1] };
}
