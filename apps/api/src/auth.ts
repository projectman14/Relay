/**
 * Management API authentication — docs/05-API.md "Authentication":
 * "Management endpoints use bearer API credentials." docs/06-SECURITY.md
 * "Authorization": "Every management resource access must be scoped to
 * the authenticated project. Never accept an object ID as proof of
 * ownership."
 *
 * A caller presents `Authorization: Bearer <raw key>`. The raw key is
 * never persisted (see `packages/db/src/schema.ts`'s `apiKeys` doc
 * comment) — only `sha256(rawKey)` is looked up. A missing, malformed, or
 * unrecognized/revoked credential is indistinguishable from the caller's
 * perspective (401 either way) — this module never reveals which case
 * occurred.
 *
 * This is the authentication PRIMITIVE only. Key issuance/rotation/
 * revocation endpoints are a separate, not-yet-built management surface
 * — see CHANGELOG.md "Deferred".
 */

import { findActiveApiKeyByHash, touchApiKeyLastUsed, type RelayDb } from '@relay/db';
import { createHash } from 'node:crypto';

export interface AuthenticatedContext {
  projectId: string;
  apiKeyId: string;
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

/**
 * Authenticates a request's bearer token against `api_keys`. Returns the
 * authenticated project/key on success, `null` otherwise (missing
 * header, malformed header, unknown hash, or revoked key — all
 * indistinguishable to the caller). Updates `last_used_at` best-effort,
 * never blocking or failing the authentication decision on that write.
 */
export async function authenticateApiKey(
  db: RelayDb,
  authorizationHeader: string | undefined,
): Promise<AuthenticatedContext | null> {
  const rawKey = extractBearerToken(authorizationHeader);
  if (!rawKey) return null;

  const key = await findActiveApiKeyByHash(db, hashApiKey(rawKey));
  if (!key) return null;

  void touchApiKeyLastUsed(db, key.id, new Date()).catch(() => {
    // Best-effort observability write — never fails authentication.
  });

  return { projectId: key.projectId, apiKeyId: key.id };
}
