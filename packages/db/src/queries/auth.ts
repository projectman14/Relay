import { eq } from 'drizzle-orm';

import type { RelayDb } from '../client.js';
import { apiKeys } from '../schema.js';

export type ApiKeyRow = typeof apiKeys.$inferSelect;

/**
 * Looks up a management API credential by its hash (never by the raw
 * key — see `schema.ts`'s doc comment on `apiKeys`). Excludes revoked
 * keys at the query level, not just in the caller's judgment, so a
 * revoked key can never authenticate regardless of caller discipline.
 */
export async function findActiveApiKeyByHash(
  db: RelayDb,
  keyHash: string,
): Promise<ApiKeyRow | null> {
  const rows = await db.select().from(apiKeys).where(eq(apiKeys.keyHash, keyHash)).limit(1);

  const row = rows[0];
  if (!row || row.revokedAt != null) return null;
  return row;
}

/**
 * Best-effort last-used timestamp update — observability only, never on
 * the authentication decision path. Callers must not await this before
 * proceeding with the authenticated request, and must swallow/log any
 * error rather than fail the request over it.
 */
export async function touchApiKeyLastUsed(db: RelayDb, apiKeyId: string, now: Date): Promise<void> {
  await db.update(apiKeys).set({ lastUsedAt: now }).where(eq(apiKeys.id, apiKeyId));
}
