import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { RelayDbHandle } from '../client.js';
import { apiKeys, projects } from '../schema.js';
import { createIsolatedTestDb } from '../test-support.js';
import { bootstrapFirstProjectAndKey, hasAnyProject } from './projects.js';

/**
 * Real-PostgreSQL tests for the fresh-installation bootstrap path
 * (`apps/api/src/bootstrap.ts`). The correctness-critical property here
 * is idempotency: a second call must create nothing and must not throw,
 * regardless of whether the first call's project came from this
 * function or from direct manual provisioning.
 */
let handle: RelayDbHandle;
let teardown: () => Promise<void>;

beforeAll(async () => {
  ({ handle, teardown } = await createIsolatedTestDb('projects'));
  await migrate(handle.db, { migrationsFolder: './migrations' });
}, 30_000);

afterAll(async () => {
  await teardown();
});

beforeEach(async () => {
  await handle.pool.query('TRUNCATE TABLE api_keys, projects CASCADE;');
});

function bootstrapInput(
  overrides: Partial<Parameters<typeof bootstrapFirstProjectAndKey>[1]> = {},
) {
  return {
    projectName: 'Default Project',
    apiKeyName: 'Bootstrap Key',
    keyHash: 'a'.repeat(64),
    keyPrefix: 'abcdefghijkl',
    now: new Date(),
    ...overrides,
  };
}

describe('hasAnyProject', () => {
  it('is false on a fresh database', async () => {
    expect(await hasAnyProject(handle.db)).toBe(false);
  });

  it('is true once any project exists', async () => {
    await handle.db.insert(projects).values({ name: 'p' });
    expect(await hasAnyProject(handle.db)).toBe(true);
  });
});

describe('bootstrapFirstProjectAndKey', () => {
  it('creates exactly one project and one API key on a fresh database', async () => {
    const result = await bootstrapFirstProjectAndKey(handle.db, bootstrapInput());

    expect(result.outcome).toBe('bootstrapped');
    if (result.outcome !== 'bootstrapped') throw new Error('unreachable');
    expect(result.project.name).toBe('Default Project');
    expect(result.apiKey.projectId).toBe(result.project.id);
    expect(result.apiKey.name).toBe('Bootstrap Key');
    expect(result.apiKey.keyHash).toBe('a'.repeat(64));

    const projectRows = await handle.db.select().from(projects);
    const keyRows = await handle.db.select().from(apiKeys);
    expect(projectRows).toHaveLength(1);
    expect(keyRows).toHaveLength(1);
  });

  it('never persists a plaintext key — only the caller-supplied hash is stored', async () => {
    const result = await bootstrapFirstProjectAndKey(
      handle.db,
      bootstrapInput({ keyHash: 'deadbeef'.repeat(8) }),
    );
    if (result.outcome !== 'bootstrapped') throw new Error('unreachable');

    const [row] = await handle.db.select().from(apiKeys);
    expect(row!.keyHash).toBe('deadbeef'.repeat(8));
    // This function only ever receives a hash — it has no plaintext to
    // leak in the first place, but assert the stored value is exactly
    // and only the hash, never anything resembling a raw `relay_...` key.
    expect(row!.keyHash.startsWith('relay_')).toBe(false);
  });

  it('is idempotent: a second call creates nothing and reports already_bootstrapped', async () => {
    const first = await bootstrapFirstProjectAndKey(handle.db, bootstrapInput());
    expect(first.outcome).toBe('bootstrapped');

    const second = await bootstrapFirstProjectAndKey(
      handle.db,
      bootstrapInput({ projectName: 'A Different Name', keyHash: 'b'.repeat(64) }),
    );
    expect(second.outcome).toBe('already_bootstrapped');
    if (second.outcome !== 'already_bootstrapped') throw new Error('unreachable');
    expect(second.existingProjectCount).toBe(1);

    const projectRows = await handle.db.select().from(projects);
    const keyRows = await handle.db.select().from(apiKeys);
    expect(projectRows).toHaveLength(1);
    expect(keyRows).toHaveLength(1);
    // The second call's (different) inputs never took effect.
    expect(projectRows[0]!.name).toBe('Default Project');
  });

  it('treats a project created by any other means as already bootstrapped', async () => {
    await handle.db.insert(projects).values({ name: 'manually provisioned' });

    const result = await bootstrapFirstProjectAndKey(handle.db, bootstrapInput());
    expect(result.outcome).toBe('already_bootstrapped');

    const keyRows = await handle.db.select().from(apiKeys);
    expect(keyRows).toHaveLength(0);
  });

  it('running it three times in a row never creates more than one project or key', async () => {
    for (let i = 0; i < 3; i++) {
      await bootstrapFirstProjectAndKey(handle.db, bootstrapInput({ keyHash: `${i}`.repeat(64) }));
    }
    const projectRows = await handle.db.select().from(projects);
    const keyRows = await handle.db.select().from(apiKeys);
    expect(projectRows).toHaveLength(1);
    expect(keyRows).toHaveLength(1);
  });
});
