import { eq } from 'drizzle-orm';

import type { RelayDb } from '../client.js';
import { sources } from '../schema.js';

export type SourceRow = typeof sources.$inferSelect;

/**
 * Looks up a source by ID and reports whether it is currently usable for
 * ingestion. Returns `null` when the source does not exist at all — the
 * caller (apps/api) treats "does not exist" and "exists but expired" the
 * same way at the HTTP layer (404), since the source ID is itself an
 * unguessable credential (docs/03-DATA-MODEL.md "Source IDs must be high
 * entropy and treated as credentials") and distinguishing the two cases in
 * the response would leak which IDs are valid to an attacker guessing IDs.
 */
export async function findSourceById(db: RelayDb, sourceId: string): Promise<SourceRow | null> {
  const [row] = await db.select().from(sources).where(eq(sources.id, sourceId)).limit(1);
  return row ?? null;
}

export function isSourceExpired(source: SourceRow, now: Date): boolean {
  return source.expiresAt != null && source.expiresAt.getTime() <= now.getTime();
}
