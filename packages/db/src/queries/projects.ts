import type { RelayDb } from '../client.js';
import { apiKeys, projects } from '../schema.js';

export type ProjectRow = typeof projects.$inferSelect;
export type ApiKeyRow = typeof apiKeys.$inferSelect;

/**
 * Fresh-installation bootstrap — see `apps/api/src/bootstrap.ts` for the
 * runnable command. There is no `/api/v1/projects` endpoint and
 * `POST /api/v1/api-keys` itself requires an authenticated key
 * (`apps/api/src/api-keys/route.ts`), so a fresh installation has no
 * product-facing way to obtain its first project/credential. This
 * module is that one-time provisioning path.
 *
 * Idempotency: a project can currently only come to exist via this
 * function (or direct manual provisioning) — there is no project
 * self-service API. "Does any project exist yet" is therefore an
 * accurate, sufficient signal for "has this installation already been
 * bootstrapped": `bootstrapFirstProjectAndKey` returns `null` and
 * creates nothing if any project row already exists, so re-running it
 * is always safe and never creates a second project or key.
 *
 * This is a plain existence-check-then-insert inside one transaction —
 * it prevents a crash between the project insert and the key insert
 * from ever leaving an orphan project with no usable key (which would
 * otherwise permanently block a retry, since the existence check would
 * then see a project and stop). It does not add a database constraint
 * (e.g. a singleton-row check) to guarantee correctness under two
 * bootstrap invocations racing at the exact same instant — an
 * extremely unlikely scenario for a one-time manual setup step, and
 * deliberately not a reason to add schema for (CLAUDE.md "Prefer ZERO
 * schema migrations" for this kind of change).
 */
export interface BootstrapFirstProjectAndKeyInput {
  projectName: string;
  apiKeyName: string;
  /** Already-hashed (`sha256`, `apps/api/src/auth.ts`'s `hashApiKey`) —
   * this module never sees, generates, or persists a plaintext key. */
  keyHash: string;
  keyPrefix: string;
  now: Date;
}

export type BootstrapFirstProjectAndKeyResult =
  | { outcome: 'bootstrapped'; project: ProjectRow; apiKey: ApiKeyRow }
  | { outcome: 'already_bootstrapped'; existingProjectCount: number };

export async function bootstrapFirstProjectAndKey(
  db: RelayDb,
  input: BootstrapFirstProjectAndKeyInput,
): Promise<BootstrapFirstProjectAndKeyResult> {
  return db.transaction(async (tx) => {
    const existing = await tx.select({ id: projects.id }).from(projects);
    if (existing.length > 0) {
      return { outcome: 'already_bootstrapped' as const, existingProjectCount: existing.length };
    }

    const [project] = await tx
      .insert(projects)
      .values({ name: input.projectName, createdAt: input.now })
      .returning();

    const [apiKey] = await tx
      .insert(apiKeys)
      .values({
        projectId: project!.id,
        name: input.apiKeyName,
        keyHash: input.keyHash,
        keyPrefix: input.keyPrefix,
        expiresAt: null,
        createdAt: input.now,
      })
      .returning();

    return { outcome: 'bootstrapped' as const, project: project!, apiKey: apiKey! };
  });
}

/** Whether any project exists yet — the same signal
 * `bootstrapFirstProjectAndKey` uses internally, exposed standalone for
 * callers (e.g. the bootstrap script's own pre-flight messaging) that
 * want to check without attempting a write. */
export async function hasAnyProject(db: RelayDb): Promise<boolean> {
  const rows = await db.select({ id: projects.id }).from(projects).limit(1);
  return rows.length > 0;
}
