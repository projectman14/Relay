import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';

import type { RelayDb } from '../client.js';
import { destinations, sources } from '../schema.js';

export type DestinationRow = typeof destinations.$inferSelect;

/**
 * Best-effort mirror of a destination's circuit-breaker state into the
 * existing `circuit_state`/`circuit_opened_at` columns (docs/03-DATA-MODEL.md
 * "destinations") — for external inspection continuity only. Redis is the
 * live, atomic, distributed coordination mechanism that actually gates
 * admission (`@relay/redis`'s `destination-circuit.ts`); this write is
 * NEVER read back to make an admission decision, so its failure or
 * staleness cannot corrupt correctness — callers should log and continue
 * on error rather than treat it as fatal. See ADR-009.
 */
export async function updateDestinationCircuitState(
  db: RelayDb,
  input: { destinationId: string; state: 'closed' | 'open' | 'half_open'; openedAt: Date | null },
): Promise<void> {
  await db
    .update(destinations)
    .set({ circuitState: input.state, circuitOpenedAt: input.openedAt })
    .where(eq(destinations.id, input.destinationId));
}

/**
 * Lists the destinations an event from this source should be delivered to
 * — the MVP routing rule (docs/04-DELIVERY-ENGINE.md / task instructions
 * "Destination routing": "source → configured destinations", no rules
 * DSL). A destination is included when it belongs to the source's project
 * and either has no `source_id` scoping (receives from any source in the
 * project — docs/03-DATA-MODEL.md "destinations" clarification) or is
 * scoped to this exact source. Disabled destinations (`disabled_at` set)
 * are excluded — nothing should route new deliveries to them.
 */
export async function listActiveDestinationsForSource(
  db: RelayDb,
  input: { projectId: string; sourceId: string },
): Promise<DestinationRow[]> {
  return db
    .select()
    .from(destinations)
    .where(
      and(
        eq(destinations.projectId, input.projectId),
        or(isNull(destinations.sourceId), eq(destinations.sourceId, input.sourceId)),
        isNull(destinations.disabledAt),
      ),
    );
}

/**
 * Operator-facing destination management — docs/05-API.md "Destinations".
 * Every function below is `projectId`-scoped under the same "not found OR
 * not yours" rule used throughout this codebase. `signingSecretCiphertext`
 * is accepted/returned as an opaque, already-encrypted string — this
 * package never encrypts/decrypts a secret itself
 * (`apps/api/src/secrets.ts` owns that).
 *
 * A destination's optional `sourceId` is a routing/scoping field, not an
 * ownership relationship (see `listActiveDestinationsForSource`'s doc
 * comment and docs/03-DATA-MODEL.md) — but its FK only requires the
 * referenced source to exist *somewhere*, not in the same project, so
 * `createDestination`/`updateDestination` explicitly verify same-project
 * ownership themselves before writing, inside the same transaction as the
 * write, so a create/update can never silently succeed with a
 * cross-project `sourceId`.
 */

export interface CreateDestinationInput {
  projectId: string;
  name: string;
  /** Omitted = the schema's own `'http'` default. */
  type?: string;
  url: string;
  sourceId?: string | null;
  signingSecretCiphertext: string;
  maxConcurrency?: number;
  rateLimitRps?: number | null;
  retryPolicy?: Record<string, unknown>;
}

export type CreateDestinationResult =
  { outcome: 'created'; destination: DestinationRow } | { outcome: 'source_not_found' };

export async function createDestination(
  db: RelayDb,
  input: CreateDestinationInput,
): Promise<CreateDestinationResult> {
  return db.transaction(async (tx) => {
    if (input.sourceId) {
      const [source] = await tx
        .select({ id: sources.id })
        .from(sources)
        .where(and(eq(sources.id, input.sourceId), eq(sources.projectId, input.projectId)))
        .limit(1);
      if (!source) return { outcome: 'source_not_found' as const };
    }

    const values: typeof destinations.$inferInsert = {
      projectId: input.projectId,
      name: input.name,
      url: input.url,
      signingSecretCiphertext: input.signingSecretCiphertext,
      sourceId: input.sourceId ?? null,
    };
    if (input.type !== undefined) values.type = input.type;
    if (input.maxConcurrency !== undefined) values.maxConcurrency = input.maxConcurrency;
    if (input.rateLimitRps !== undefined) values.rateLimitRps = input.rateLimitRps;
    if (input.retryPolicy !== undefined) values.retryPolicy = input.retryPolicy;

    const [row] = await tx.insert(destinations).values(values).returning();
    return { outcome: 'created' as const, destination: row! };
  });
}

export interface ListDestinationsInput {
  projectId: string;
  limit: number;
  /** Keyset cursor: `(createdAt, id)` DESC, same convention as every
   * other list endpoint (ADR-008). */
  cursor?: { createdAt: Date; id: string } | null;
  sourceId?: string;
}

export async function listDestinationsForProject(
  db: RelayDb,
  input: ListDestinationsInput,
): Promise<DestinationRow[]> {
  const conditions = [eq(destinations.projectId, input.projectId)];
  if (input.sourceId) conditions.push(eq(destinations.sourceId, input.sourceId));
  if (input.cursor) {
    conditions.push(
      sql`(${destinations.createdAt}, ${destinations.id}) < (${input.cursor.createdAt.toISOString()}, ${input.cursor.id})`,
    );
  }

  return db
    .select()
    .from(destinations)
    .where(and(...conditions))
    .orderBy(desc(destinations.createdAt), desc(destinations.id))
    .limit(input.limit);
}

export async function findDestinationForProject(
  db: RelayDb,
  input: { destinationId: string; projectId: string },
): Promise<DestinationRow | null> {
  const rows = await db
    .select()
    .from(destinations)
    .where(
      and(eq(destinations.id, input.destinationId), eq(destinations.projectId, input.projectId)),
    )
    .limit(1);
  return rows[0] ?? null;
}

export interface UpdateDestinationInput {
  destinationId: string;
  projectId: string;
  /** Every field is `undefined` = "leave unchanged" — this is a partial
   * update. `rateLimitRps`/`sourceId`/`disabledAt` can still be
   * explicitly set to `null` (distinct from `undefined`) to clear them —
   * `sourceId: null` unscopes the destination back to "any source in the
   * project"; `disabledAt: null` re-enables a previously soft-deleted
   * destination. */
  name?: string;
  url?: string;
  maxConcurrency?: number;
  rateLimitRps?: number | null;
  retryPolicy?: Record<string, unknown>;
  sourceId?: string | null;
  disabledAt?: Date | null;
}

export type UpdateDestinationResult =
  | { outcome: 'updated'; destination: DestinationRow }
  | { outcome: 'not_found' }
  | { outcome: 'source_not_found' };

/** Same atomic-conditional-write pattern as `updateSource` — the
 * project-ownership check and the write happen in one statement, never a
 * read-then-write — plus, inside the same transaction, the same
 * same-project verification `createDestination` does whenever `sourceId`
 * is being changed to a non-null value. */
export async function updateDestination(
  db: RelayDb,
  input: UpdateDestinationInput,
): Promise<UpdateDestinationResult> {
  return db.transaction(async (tx) => {
    if (input.sourceId !== undefined && input.sourceId !== null) {
      const [source] = await tx
        .select({ id: sources.id })
        .from(sources)
        .where(and(eq(sources.id, input.sourceId), eq(sources.projectId, input.projectId)))
        .limit(1);
      if (!source) return { outcome: 'source_not_found' as const };
    }

    const updates: Partial<typeof destinations.$inferInsert> = {};
    if (input.name !== undefined) updates.name = input.name;
    if (input.url !== undefined) updates.url = input.url;
    if (input.maxConcurrency !== undefined) updates.maxConcurrency = input.maxConcurrency;
    if (input.rateLimitRps !== undefined) updates.rateLimitRps = input.rateLimitRps;
    if (input.retryPolicy !== undefined) updates.retryPolicy = input.retryPolicy;
    if (input.sourceId !== undefined) updates.sourceId = input.sourceId;
    if (input.disabledAt !== undefined) updates.disabledAt = input.disabledAt;

    if (Object.keys(updates).length === 0) {
      const [row] = await tx
        .select()
        .from(destinations)
        .where(
          and(
            eq(destinations.id, input.destinationId),
            eq(destinations.projectId, input.projectId),
          ),
        )
        .limit(1);
      return row
        ? { outcome: 'updated' as const, destination: row }
        : { outcome: 'not_found' as const };
    }

    const rows = await tx
      .update(destinations)
      .set(updates)
      .where(
        and(eq(destinations.id, input.destinationId), eq(destinations.projectId, input.projectId)),
      )
      .returning();
    return rows[0]
      ? { outcome: 'updated' as const, destination: rows[0] }
      : { outcome: 'not_found' as const };
  });
}

/**
 * Soft-delete: `DELETE /api/v1/destinations/:id` sets `disabled_at = now`
 * rather than removing the row. Every FK in `schema.ts` referencing
 * `destinations.id` is `ON DELETE RESTRICT` (`deliveries.destination_id`),
 * so a real row delete would fail with a foreign-key violation the first
 * time the destination has ever received a delivery — this reuses the
 * column `listActiveDestinationsForSource` already excludes from routing
 * and the column execution's admission layer already treats as
 * authoritative, requiring no new schema/migration (ADR-015). Existing
 * delivery/attempt history referencing this destination is untouched.
 */
export async function disableDestination(
  db: RelayDb,
  input: { destinationId: string; projectId: string; now: Date },
): Promise<DestinationRow | null> {
  const rows = await db
    .update(destinations)
    .set({ disabledAt: input.now })
    .where(
      and(eq(destinations.id, input.destinationId), eq(destinations.projectId, input.projectId)),
    )
    .returning();
  return rows[0] ?? null;
}
