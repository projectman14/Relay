import { and, desc, eq, sql } from 'drizzle-orm';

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

/**
 * Operator-facing source management — docs/05-API.md "Sources". Unlike
 * `findSourceById` above (used only by ingestion, where the source ID
 * itself is the trust boundary — see that function's doc comment), every
 * function below is explicitly `projectId`-scoped: a source belonging to
 * a different project is indistinguishable from a nonexistent one to the
 * caller, the same "not found OR not yours" rule used everywhere else in
 * this codebase (`findApiKeyForProject`, `findDeliveryForProject`, etc.).
 *
 * `signingSecretCiphertext` is accepted/returned as an opaque,
 * already-encrypted string here — this package never encrypts or
 * decrypts a secret itself (`apps/api/src/secrets.ts` owns that), it only
 * persists/retrieves whatever ciphertext the caller supplies.
 */

export interface CreateSourceInput {
  projectId: string;
  name: string;
  provider: string;
  signingSecretCiphertext: string | null;
  expiresAt: Date | null;
}

export async function createSource(db: RelayDb, input: CreateSourceInput): Promise<SourceRow> {
  const [row] = await db
    .insert(sources)
    .values({
      projectId: input.projectId,
      name: input.name,
      provider: input.provider,
      signingSecretCiphertext: input.signingSecretCiphertext,
      expiresAt: input.expiresAt,
    })
    .returning();
  return row!;
}

export interface ListSourcesInput {
  projectId: string;
  limit: number;
  /** Keyset cursor: `(createdAt, id)` DESC, same convention as every
   * other list endpoint (ADR-008). */
  cursor?: { createdAt: Date; id: string } | null;
}

export async function listSourcesForProject(
  db: RelayDb,
  input: ListSourcesInput,
): Promise<SourceRow[]> {
  const conditions = [eq(sources.projectId, input.projectId)];
  if (input.cursor) {
    conditions.push(
      sql`(${sources.createdAt}, ${sources.id}) < (${input.cursor.createdAt.toISOString()}, ${input.cursor.id})`,
    );
  }

  return db
    .select()
    .from(sources)
    .where(and(...conditions))
    .orderBy(desc(sources.createdAt), desc(sources.id))
    .limit(input.limit);
}

export async function findSourceForProject(
  db: RelayDb,
  input: { sourceId: string; projectId: string },
): Promise<SourceRow | null> {
  const rows = await db
    .select()
    .from(sources)
    .where(and(eq(sources.id, input.sourceId), eq(sources.projectId, input.projectId)))
    .limit(1);
  return rows[0] ?? null;
}

export interface UpdateSourceInput {
  sourceId: string;
  projectId: string;
  /** Every field is `undefined` = "leave unchanged" — this is a partial
   * update, not a full replace. `expiresAt`/`signingSecretCiphertext` can
   * still be explicitly set to `null` (distinct from `undefined`) to
   * clear them. */
  name?: string;
  provider?: string;
  signingSecretCiphertext?: string | null;
  expiresAt?: Date | null;
}

/** Conditional `UPDATE ... WHERE id = ? AND project_id = ? RETURNING *`
 * — a single atomic statement that is both the ownership check and the
 * write, never a read-then-write (same pattern as `revokeApiKey`).
 * Returns `null` under the same "not found OR not yours" rule as
 * `findSourceForProject`. */
export async function updateSource(
  db: RelayDb,
  input: UpdateSourceInput,
): Promise<SourceRow | null> {
  const updates: Partial<typeof sources.$inferInsert> = {};
  if (input.name !== undefined) updates.name = input.name;
  if (input.provider !== undefined) updates.provider = input.provider;
  if (input.signingSecretCiphertext !== undefined) {
    updates.signingSecretCiphertext = input.signingSecretCiphertext;
  }
  if (input.expiresAt !== undefined) updates.expiresAt = input.expiresAt;

  if (Object.keys(updates).length === 0) {
    return findSourceForProject(db, { sourceId: input.sourceId, projectId: input.projectId });
  }

  const rows = await db
    .update(sources)
    .set(updates)
    .where(and(eq(sources.id, input.sourceId), eq(sources.projectId, input.projectId)))
    .returning();
  return rows[0] ?? null;
}

/**
 * Soft-delete: `DELETE /api/v1/sources/:id` sets `expires_at = now`
 * rather than removing the row. Every FK in `schema.ts` referencing
 * `sources.id` is `ON DELETE RESTRICT` (`events.source_id`,
 * `destinations.source_id`), so a real row delete would fail with a
 * foreign-key violation the first time the source has ever been used —
 * this reuses the column ingestion already consults via
 * `isSourceExpired`, requiring no new schema/migration (ADR-015).
 */
export async function expireSource(
  db: RelayDb,
  input: { sourceId: string; projectId: string; now: Date },
): Promise<SourceRow | null> {
  const rows = await db
    .update(sources)
    .set({ expiresAt: input.now })
    .where(and(eq(sources.id, input.sourceId), eq(sources.projectId, input.projectId)))
    .returning();
  return rows[0] ?? null;
}
