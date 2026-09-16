/**
 * Distributed management-API-authentication rate limiting (ADR-011): a
 * token bucket per caller-derived identifier, coordinated in Redis so the
 * limit holds across every API instance rather than per-process. Reuses
 * `RATE_LIMIT_ADMIT_SCRIPT` — the exact same mechanics as
 * `destination-rate-limiter.ts`, under a distinct key namespace
 * (`authRateLimitKey`, never `destinationRateLimitKey`) so the two can
 * never collide.
 *
 * `identifier` must be a safe derived dimension (e.g. `ip:<clientIp>` or
 * `prefix:<keyPrefix>`) — never the raw presented credential, its hash,
 * or anything else that could let a Redis key leak credential material.
 */

import type { Redis } from 'ioredis';

import { authRateLimitKey } from './keys.js';
import { RATE_LIMIT_ADMIT_SCRIPT } from './lua-scripts.js';

export interface AdmitAuthRateLimitInput {
  identifier: string;
  ratePerSecond: number;
  /** Bucket size — the maximum burst above the sustained rate. */
  burstCapacity: number;
  now: Date;
  /** Housekeeping TTL (seconds) refreshed on every call, so an
   * actively-attacked identifier's bucket is never evicted mid-use; an
   * idle one simply expires and starts full again later. */
  bucketTtlSeconds: number;
}

export interface RateLimitAdmission {
  allowed: boolean;
  /** Exact wait (ms) until at least one token would be available —
   * `0` when `allowed` is `true`. */
  retryAfterMs: number;
}

export async function admitAuthRateLimit(
  client: Redis,
  input: AdmitAuthRateLimitInput,
): Promise<RateLimitAdmission> {
  const result = (await client.eval(
    RATE_LIMIT_ADMIT_SCRIPT,
    1,
    authRateLimitKey(input.identifier),
    input.now.getTime(),
    input.ratePerSecond,
    input.burstCapacity,
    input.bucketTtlSeconds,
  )) as [number, number];

  return { allowed: result[0] === 1, retryAfterMs: result[1] };
}
