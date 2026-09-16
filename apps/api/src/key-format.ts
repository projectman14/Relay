/**
 * Management API-key format (ADR-011).
 *
 *   relay_<prefix>_<secret>
 *
 * - `prefix`: 12 characters, base64url alphabet, generated from
 *   `randomBytes(9)` — NOT secret material. Safe to store in plaintext
 *   (`apiKeys.keyPrefix`), log, and display indefinitely; used for
 *   operator identification ("which key is this?") and as a pre-hash
 *   rate-limiting dimension (`apps/api/src/auth.ts`) that never touches
 *   the secret itself.
 * - `secret`: 43 characters, base64url alphabet, generated from
 *   `randomBytes(32)` — 256 bits of cryptographically secure randomness
 *   (`node:crypto`'s CSPRNG, never `Math.random`, a UUID, or anything
 *   timestamp-derived).
 *
 * The full string (`relay_<prefix>_<secret>`) is what gets hashed
 * (`sha256`, ADR-010) and stored as `keyHash`; the raw value is returned
 * to the caller exactly once, at creation, and never persisted anywhere.
 */

import { randomBytes } from 'node:crypto';

const KEY_PREFIX_TOKEN = 'relay';
const STATIC_PREFIX = `${KEY_PREFIX_TOKEN}_`;

/** `randomBytes(9)` base64url-encodes to exactly 12 characters (9 bytes =
 * 72 bits, 6 bits/char, no padding) — a fixed length, which matters for
 * `extractKeyPrefix` below. */
const PREFIX_LENGTH = 12;

export interface GeneratedApiKey {
  /** The full plaintext credential — display/return exactly once. */
  rawKey: string;
  /** The non-secret public identifier — safe to store/log/display. */
  keyPrefix: string;
}

export function generateApiKey(): GeneratedApiKey {
  const keyPrefix = randomBytes(9).toString('base64url'); // 12 chars
  const secret = randomBytes(32).toString('base64url'); // 43 chars, 256 bits
  return { rawKey: `${STATIC_PREFIX}${keyPrefix}_${secret}`, keyPrefix };
}

/**
 * Extracts the non-secret prefix from a presented raw key, without
 * hashing or touching the database — used to derive a cheap,
 * pre-lookup rate-limiting dimension (`apps/api/src/auth.ts`). Returns
 * `null` for anything not matching the `relay_<prefix>_<secret>` shape;
 * callers must treat that as "no prefix dimension available" (the
 * IP-based rate-limit dimension still applies), never as a validation
 * error to surface to the caller (a malformed credential still gets a
 * uniform 401 — see `docs/06-SECURITY.md` "Data exposure").
 *
 * Deliberately does NOT `split('_')`: the base64url alphabet used for
 * both `prefix` and `secret` legally includes `_`, so a naive split can
 * produce more than 3 parts and silently fail to find the prefix for a
 * substantial fraction of generated keys. `PREFIX_LENGTH` is fixed by
 * construction, so fixed-offset slicing is used instead.
 */
export function extractKeyPrefix(rawKey: string): string | null {
  if (!rawKey.startsWith(STATIC_PREFIX)) return null;
  const rest = rawKey.slice(STATIC_PREFIX.length);
  if (rest.length <= PREFIX_LENGTH || rest[PREFIX_LENGTH] !== '_') return null;
  const prefix = rest.slice(0, PREFIX_LENGTH);
  return prefix.length > 0 ? prefix : null;
}
