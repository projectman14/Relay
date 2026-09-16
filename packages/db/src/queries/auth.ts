import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';

import type { RelayDb } from '../client.js';
import { apiKeys } from '../schema.js';

export type ApiKeyRow = typeof apiKeys.$inferSelect;

/**
 * Management API credential lifecycle — docs/05-API.md "API keys",
 * ADR-010, ADR-011. The authentication lookup
 * (`findActiveApiKeyByHash`) is the hot path (every management request);
 * everything else here is the lower-traffic lifecycle surface
 * (`apps/api/src/api-keys/route.ts`).
 */

/**
 * Looks up a management API credential by its hash (never by the raw
 * key — see `schema.ts`'s doc comment on `apiKeys`). Excludes revoked
 * and expired keys at the query level, not just in the caller's
 * judgment, so neither can ever authenticate regardless of caller
 * discipline. Expiry boundary: `expires_at <= now` is expired (an
 * exact-now expiry is not granted one more valid instant).
 *
 * A single indexed lookup on the unique `key_hash` index — no table
 * scan, no loading of unrelated rows.
 */
export async function findActiveApiKeyByHash(
  db: RelayDb,
  keyHash: string,
  now: Date = new Date(),
): Promise<ApiKeyRow | null> {
  const rows = await db
    .select()
    .from(apiKeys)
    .where(
      and(
        eq(apiKeys.keyHash, keyHash),
        isNull(apiKeys.revokedAt),
        or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, now)),
      ),
    )
    .limit(1);

  return rows[0] ?? null;
}

/**
 * Best-effort last-used timestamp update — observability only, never on
 * the authentication decision path. Callers must not await this before
 * proceeding with the authenticated request, and must swallow/log any
 * error rather than fail the request over it. See
 * `apps/api/src/auth.ts` for the throttling strategy that keeps this off
 * the hot write path.
 */
export async function touchApiKeyLastUsed(db: RelayDb, apiKeyId: string, now: Date): Promise<void> {
  await db.update(apiKeys).set({ lastUsedAt: now }).where(eq(apiKeys.id, apiKeyId));
}

export interface CreateApiKeyInput {
  projectId: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  expiresAt: Date | null;
  now: Date;
}

/** Creates a new key row. The caller (`apps/api/src/api-keys/route.ts`)
 * holds the plaintext secret only transiently, in memory, to compute
 * `keyHash`/`keyPrefix` and return it exactly once — it is never passed
 * to or stored by this function. */
export async function createApiKey(db: RelayDb, input: CreateApiKeyInput): Promise<ApiKeyRow> {
  const [row] = await db
    .insert(apiKeys)
    .values({
      projectId: input.projectId,
      name: input.name,
      keyHash: input.keyHash,
      keyPrefix: input.keyPrefix,
      expiresAt: input.expiresAt,
      createdAt: input.now,
    })
    .returning();
  return row!;
}

/** Fetches one key scoped to `projectId` — the same "not found OR not
 * yours" rule as every other project-scoped query in this codebase
 * (`findDeliveryForProject` etc.): a key belonging to a different
 * project is indistinguishable from a nonexistent one. */
export async function findApiKeyForProject(
  db: RelayDb,
  input: { apiKeyId: string; projectId: string },
): Promise<ApiKeyRow | null> {
  const rows = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.id, input.apiKeyId), eq(apiKeys.projectId, input.projectId)))
    .limit(1);
  return rows[0] ?? null;
}

export interface ListApiKeysInput {
  projectId: string;
  limit: number;
  cursor?: { createdAt: Date; id: string } | null;
}

/** Keyset-paginated, newest first — metadata only; callers must never
 * select/return `keyHash` from this (the route layer's response
 * shaping is the actual enforcement point, but this query itself has no
 * reason to need the hash for a listing view). */
export async function listApiKeysForProject(
  db: RelayDb,
  input: ListApiKeysInput,
): Promise<ApiKeyRow[]> {
  const conditions = [eq(apiKeys.projectId, input.projectId)];
  if (input.cursor) {
    conditions.push(
      sql`(${apiKeys.createdAt}, ${apiKeys.id}) < (${input.cursor.createdAt.toISOString()}, ${input.cursor.id})`,
    );
  }

  return db
    .select()
    .from(apiKeys)
    .where(and(...conditions))
    .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id))
    .limit(input.limit);
}

/**
 * Revokes a key, scoped to `projectId` and idempotent: a conditional
 * `UPDATE ... WHERE revoked_at IS NULL` means calling this twice never
 * moves `revoked_at` backwards (or anywhere) the second time — the
 * second call simply affects zero rows. The caller re-reads the current
 * row either way (`findApiKeyForProject`) so a repeat revoke still
 * reports success with the original revocation time, not an error —
 * docs/05-API.md "API keys": "revocation must be idempotent."
 */
export async function revokeApiKey(
  db: RelayDb,
  input: { apiKeyId: string; projectId: string; now: Date },
): Promise<boolean> {
  const rows = await db
    .update(apiKeys)
    .set({ revokedAt: input.now })
    .where(
      and(
        eq(apiKeys.id, input.apiKeyId),
        eq(apiKeys.projectId, input.projectId),
        isNull(apiKeys.revokedAt),
      ),
    )
    .returning({ id: apiKeys.id });
  return rows.length > 0;
}

export interface RotateApiKeyInput {
  oldApiKeyId: string;
  projectId: string;
  newKeyHash: string;
  newKeyPrefix: string;
  newName: string;
  newExpiresAt: Date | null;
  now: Date;
}

export type RotateApiKeyResult =
  { outcome: 'not_found' } | { outcome: 'rotated'; newKey: ApiKeyRow };

/**
 * Rotation (ADR-011): creates a brand-new key row (new id, new secret,
 * same project) and points the old key's `rotatedTo` at it — one
 * transaction, so the two never diverge (a new key without its origin
 * marked, or vice versa). Does NOT revoke the old key — see
 * `apiKeys.rotatedTo`'s doc comment; an operator revokes the old key
 * separately once the new one is deployed. `not_found` if the old key
 * doesn't exist or belongs to a different project — never revealing
 * cross-project existence.
 */
export async function rotateApiKey(
  db: RelayDb,
  input: RotateApiKeyInput,
): Promise<RotateApiKeyResult> {
  return db.transaction(async (tx) => {
    const [oldKey] = await tx
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.id, input.oldApiKeyId), eq(apiKeys.projectId, input.projectId)))
      .limit(1);

    if (!oldKey) {
      return { outcome: 'not_found' as const };
    }

    const [newKey] = await tx
      .insert(apiKeys)
      .values({
        projectId: input.projectId,
        name: input.newName,
        keyHash: input.newKeyHash,
        keyPrefix: input.newKeyPrefix,
        expiresAt: input.newExpiresAt,
        createdAt: input.now,
      })
      .returning();

    await tx.update(apiKeys).set({ rotatedTo: newKey!.id }).where(eq(apiKeys.id, oldKey.id));

    return { outcome: 'rotated' as const, newKey: newKey! };
  });
}
