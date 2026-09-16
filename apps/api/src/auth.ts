/**
 * Management API authentication — docs/05-API.md "Authentication":
 * "Management endpoints use bearer API credentials." docs/06-SECURITY.md
 * "Authorization": "Every management resource access must be scoped to
 * the authenticated project. Never accept an object ID as proof of
 * ownership." ADR-010 (mechanism), ADR-011 (rate limiting/lifecycle).
 *
 * A caller presents `Authorization: Bearer <raw key>`. The raw key is
 * never persisted (see `packages/db/src/schema.ts`'s `apiKeys` doc
 * comment) — only `sha256(rawKey)` is looked up. A missing, malformed,
 * unrecognized, revoked, or expired credential is indistinguishable from
 * the caller's perspective (401 either way — see `AuthResult`'s
 * `'unauthenticated'` outcome) — this module never reveals which case
 * occurred.
 *
 * ## Ordering (hot path)
 *
 * ```
 * Authorization header -> extract token -> rate-limit check (Redis,
 * pre-hash) -> hash -> indexed DB lookup (revoked/expired excluded at
 * the query) -> throttled last-used touch -> authenticated context
 * ```
 *
 * Rate limiting happens BEFORE hashing/DB work so an attacker cannot use
 * volume to force unnecessary database load — a rejected attempt costs
 * one Redis round trip, nothing else. A successful lookup costs exactly
 * one additional indexed DB read; `last_used_at` is only written when
 * throttled staleness requires it (see `shouldTouchLastUsed`), never on
 * every request.
 */

import { findActiveApiKeyByHash, touchApiKeyLastUsed, type RelayDb } from '@relay/db';
import { admitAuthRateLimit, type Redis } from '@relay/redis';
import { createHash } from 'node:crypto';

import { extractKeyPrefix } from './key-format.js';

/** Minimal logging surface this module needs — structurally compatible
 * with both Pino's `Logger` and Fastify's `FastifyBaseLogger`, so callers
 * can pass `request.log` directly without a type mismatch. */
export interface AuthWarnLogger {
  warn(obj: unknown, msg?: string): void;
}

export interface AuthenticatedContext {
  projectId: string;
  apiKeyId: string;
}

export type AuthResult =
  | ({ outcome: 'authenticated' } & AuthenticatedContext)
  | { outcome: 'unauthenticated' }
  | { outcome: 'rate_limited'; retryAfterMs: number };

export interface AuthRateLimitConfig {
  ratePerSecond: number;
  burstMultiplier: number;
  bucketTtlSeconds: number;
}

export function hashApiKey(rawKey: string): string {
  return createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

/** Extracts the raw key from an `Authorization: Bearer <key>` header
 * value. Returns `null` for a missing/malformed header. */
export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(\S+)$/.exec(authorizationHeader);
  return match ? match[1]! : null;
}

/** Only re-write `last_used_at` when it's missing or stale beyond this
 * threshold — approximately accurate without a write on every request
 * (see module doc "Ordering"). Never a correctness dependency: nothing
 * reads this value to make an authentication decision. */
const LAST_USED_THROTTLE_MS = 5 * 60_000;

function shouldTouchLastUsed(lastUsedAt: Date | null, now: Date): boolean {
  return !lastUsedAt || now.getTime() - lastUsedAt.getTime() > LAST_USED_THROTTLE_MS;
}

export interface AuthenticateApiKeyDependencies {
  db: RelayDb;
  redis: Redis;
}

export interface AuthenticateApiKeyInput {
  authorizationHeader: string | undefined;
  /** The caller's client IP, already resolved per the deployment's proxy
   * trust configuration (`env.TRUST_PROXY` -> Fastify's `trustProxy`,
   * never a raw unconditionally-trusted forwarded header) — see
   * `app.ts`. */
  clientIp: string;
  now?: Date;
}

/**
 * Authenticates a request's bearer token, rate-limited on two
 * independent dimensions so neither a single noisy IP nor a single
 * targeted key can affect unrelated traffic (ADR-011):
 *
 * - `ip:<clientIp>` — bounds raw attempt volume from one network origin
 *   (malformed/garbage credentials included — this bucket is consulted
 *   even when no token could be parsed at all).
 * - `prefix:<keyPrefix>` — bounds attempts against one specific key
 *   identity across many source IPs (a distributed brute-force against a
 *   leaked/guessed prefix), only when a well-formed prefix could be
 *   extracted from the presented token without hashing it.
 *
 * Neither identifier is the raw key, its hash, or anything secret —
 * `keyPrefix` is already a non-secret, publicly-displayed field (see
 * `key-format.ts`).
 */
export async function authenticateApiKey(
  deps: AuthenticateApiKeyDependencies,
  input: AuthenticateApiKeyInput,
  rateLimit: AuthRateLimitConfig,
  logger?: AuthWarnLogger,
): Promise<AuthResult> {
  const now = input.now ?? new Date();
  const rawKey = extractBearerToken(input.authorizationHeader);

  const identifiers = [`ip:${input.clientIp}`];
  const prefix = rawKey ? extractKeyPrefix(rawKey) : null;
  if (prefix) identifiers.push(`prefix:${prefix}`);

  // Deliberately fails OPEN if Redis itself is unavailable, unlike
  // destination admission's fail-closed policy (ADR-009): the actual
  // authentication decision below (hash + indexed DB lookup) remains
  // fully authoritative and correct regardless of Redis's state, and
  // this is abuse-prevention defense-in-depth, not a correctness
  // invariant. Failing closed here would mean a Redis outage locks
  // operators out of the entire management API — including the
  // recovery tools (delivery inspection, replay, key revocation) they
  // may need *during* that exact kind of incident.
  for (const identifier of identifiers) {
    try {
      const admission = await admitAuthRateLimit(deps.redis, {
        identifier,
        ratePerSecond: rateLimit.ratePerSecond,
        burstCapacity: rateLimit.ratePerSecond * rateLimit.burstMultiplier,
        now,
        bucketTtlSeconds: rateLimit.bucketTtlSeconds,
      });
      if (!admission.allowed) {
        return { outcome: 'rate_limited', retryAfterMs: admission.retryAfterMs };
      }
    } catch (error) {
      logger?.warn({ err: error }, 'auth rate-limit check failed — failing open for this request');
    }
  }

  if (!rawKey) return { outcome: 'unauthenticated' };

  const key = await findActiveApiKeyByHash(deps.db, hashApiKey(rawKey), now);
  if (!key) return { outcome: 'unauthenticated' };

  if (shouldTouchLastUsed(key.lastUsedAt, now)) {
    void touchApiKeyLastUsed(deps.db, key.id, now).catch(() => {
      // Best-effort observability write — never fails authentication.
    });
  }

  return { outcome: 'authenticated', projectId: key.projectId, apiKeyId: key.id };
}
