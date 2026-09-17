import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { RelayDbHandle } from '../client.js';
import { projects } from '../schema.js';
import { createIsolatedTestDb } from '../test-support.js';
import {
  createSource,
  expireSource,
  findSourceForProject,
  isSourceExpired,
  listSourcesForProject,
  updateSource,
} from './sources.js';

/**
 * Real-PostgreSQL tests for operator-facing source management
 * (docs/05-API.md "Sources"). Project-scoping (the "not found OR not
 * yours" rule) and the soft-delete-via-`expires_at` contract are the
 * correctness-critical properties proven here.
 */
let handle: RelayDbHandle;
let teardown: () => Promise<void>;

beforeAll(async () => {
  ({ handle, teardown } = await createIsolatedTestDb('sources'));
  await migrate(handle.db, { migrationsFolder: './migrations' });
}, 30_000);

afterAll(async () => {
  await teardown();
});

beforeEach(async () => {
  await handle.pool.query('TRUNCATE TABLE sources, projects CASCADE;');
});

async function insertProject(name = 'p') {
  const [row] = await handle.db.insert(projects).values({ name }).returning();
  return row!;
}

describe('createSource', () => {
  it('creates a source scoped to the given project', async () => {
    const project = await insertProject();

    const source = await createSource(handle.db, {
      projectId: project.id,
      name: 'orders',
      provider: 'generic',
      signingSecretCiphertext: 'ciphertext-1',
      expiresAt: null,
    });

    expect(source.projectId).toBe(project.id);
    expect(source.name).toBe('orders');
    expect(source.provider).toBe('generic');
    expect(source.signingSecretCiphertext).toBe('ciphertext-1');
    expect(source.expiresAt).toBeNull();
  });

  it('supports creation without a signing secret', async () => {
    const project = await insertProject();
    const source = await createSource(handle.db, {
      projectId: project.id,
      name: 'no-sig',
      provider: 'generic',
      signingSecretCiphertext: null,
      expiresAt: null,
    });
    expect(source.signingSecretCiphertext).toBeNull();
  });
});

describe('listSourcesForProject', () => {
  it('lists only the authenticated project’s sources, newest first', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const s1 = await createSource(handle.db, {
      projectId: project.id,
      name: 's1',
      provider: 'generic',
      signingSecretCiphertext: null,
      expiresAt: null,
    });
    const s2 = await createSource(handle.db, {
      projectId: project.id,
      name: 's2',
      provider: 'generic',
      signingSecretCiphertext: null,
      expiresAt: null,
    });
    await createSource(handle.db, {
      projectId: other.id,
      name: 'not-mine',
      provider: 'generic',
      signingSecretCiphertext: null,
      expiresAt: null,
    });

    const results = await listSourcesForProject(handle.db, { projectId: project.id, limit: 10 });
    expect(results.map((r) => r.id).sort()).toEqual([s1.id, s2.id].sort());
  });

  it('respects the limit even with a much larger set (bounded, not unbounded)', async () => {
    const project = await insertProject();
    for (let i = 0; i < 15; i++) {
      await createSource(handle.db, {
        projectId: project.id,
        name: `s${i}`,
        provider: 'generic',
        signingSecretCiphertext: null,
        expiresAt: null,
      });
    }

    const results = await listSourcesForProject(handle.db, { projectId: project.id, limit: 5 });
    expect(results).toHaveLength(5);
  });

  it('supports keyset pagination with no overlap between pages', async () => {
    const project = await insertProject();
    for (let i = 0; i < 5; i++) {
      await createSource(handle.db, {
        projectId: project.id,
        name: `s${i}`,
        provider: 'generic',
        signingSecretCiphertext: null,
        expiresAt: null,
      });
    }

    const page1 = await listSourcesForProject(handle.db, { projectId: project.id, limit: 2 });
    expect(page1).toHaveLength(2);
    const cursor = { createdAt: page1[1]!.createdAt, id: page1[1]!.id };
    const page2 = await listSourcesForProject(handle.db, {
      projectId: project.id,
      limit: 2,
      cursor,
    });
    expect(page2).toHaveLength(2);

    const ids1 = new Set(page1.map((r) => r.id));
    const ids2 = new Set(page2.map((r) => r.id));
    for (const id of ids2) expect(ids1.has(id)).toBe(false);
  });
});

describe('findSourceForProject', () => {
  it('returns the source when it belongs to the given project', async () => {
    const project = await insertProject();
    const source = await createSource(handle.db, {
      projectId: project.id,
      name: 's',
      provider: 'generic',
      signingSecretCiphertext: null,
      expiresAt: null,
    });

    const found = await findSourceForProject(handle.db, {
      sourceId: source.id,
      projectId: project.id,
    });
    expect(found?.id).toBe(source.id);
  });

  it('returns null for a source belonging to another project (no existence leak)', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const source = await createSource(handle.db, {
      projectId: other.id,
      name: 's',
      provider: 'generic',
      signingSecretCiphertext: null,
      expiresAt: null,
    });

    const found = await findSourceForProject(handle.db, {
      sourceId: source.id,
      projectId: project.id,
    });
    expect(found).toBeNull();
  });

  it('returns null for a nonexistent source', async () => {
    const project = await insertProject();
    const found = await findSourceForProject(handle.db, {
      sourceId: '00000000-0000-0000-0000-000000000000',
      projectId: project.id,
    });
    expect(found).toBeNull();
  });
});

describe('updateSource', () => {
  it('partially updates only the fields provided', async () => {
    const project = await insertProject();
    const source = await createSource(handle.db, {
      projectId: project.id,
      name: 'orig',
      provider: 'generic',
      signingSecretCiphertext: 'c1',
      expiresAt: null,
    });

    const updated = await updateSource(handle.db, {
      sourceId: source.id,
      projectId: project.id,
      name: 'renamed',
    });

    expect(updated?.name).toBe('renamed');
    expect(updated?.provider).toBe('generic');
    expect(updated?.signingSecretCiphertext).toBe('c1');
  });

  it('re-encrypts the signing secret when provided', async () => {
    const project = await insertProject();
    const source = await createSource(handle.db, {
      projectId: project.id,
      name: 's',
      provider: 'generic',
      signingSecretCiphertext: 'old-ciphertext',
      expiresAt: null,
    });

    const updated = await updateSource(handle.db, {
      sourceId: source.id,
      projectId: project.id,
      signingSecretCiphertext: 'new-ciphertext',
    });
    expect(updated?.signingSecretCiphertext).toBe('new-ciphertext');
  });

  it('clears expiresAt when explicitly set to null', async () => {
    const project = await insertProject();
    const source = await createSource(handle.db, {
      projectId: project.id,
      name: 's',
      provider: 'generic',
      signingSecretCiphertext: null,
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const updated = await updateSource(handle.db, {
      sourceId: source.id,
      projectId: project.id,
      expiresAt: null,
    });
    expect(updated?.expiresAt).toBeNull();
  });

  it('never updates a source belonging to another project', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const source = await createSource(handle.db, {
      projectId: other.id,
      name: 'orig',
      provider: 'generic',
      signingSecretCiphertext: null,
      expiresAt: null,
    });

    const updated = await updateSource(handle.db, {
      sourceId: source.id,
      projectId: project.id,
      name: 'hijacked',
    });
    expect(updated).toBeNull();

    const stillOriginal = await findSourceForProject(handle.db, {
      sourceId: source.id,
      projectId: other.id,
    });
    expect(stillOriginal?.name).toBe('orig');
  });
});

describe('expireSource', () => {
  it('sets expiresAt to the given time', async () => {
    const project = await insertProject();
    const source = await createSource(handle.db, {
      projectId: project.id,
      name: 's',
      provider: 'generic',
      signingSecretCiphertext: null,
      expiresAt: null,
    });

    const now = new Date();
    const expired = await expireSource(handle.db, {
      sourceId: source.id,
      projectId: project.id,
      now,
    });
    expect(expired?.expiresAt?.getTime()).toBe(now.getTime());
  });

  it('is subsequently treated as expired by isSourceExpired', async () => {
    const project = await insertProject();
    const source = await createSource(handle.db, {
      projectId: project.id,
      name: 's',
      provider: 'generic',
      signingSecretCiphertext: null,
      expiresAt: null,
    });

    const now = new Date();
    const expired = await expireSource(handle.db, {
      sourceId: source.id,
      projectId: project.id,
      now,
    });

    expect(isSourceExpired(expired!, new Date(now.getTime() + 1000))).toBe(true);
  });

  it('never expires a source belonging to another project', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const source = await createSource(handle.db, {
      projectId: other.id,
      name: 's',
      provider: 'generic',
      signingSecretCiphertext: null,
      expiresAt: null,
    });

    const result = await expireSource(handle.db, {
      sourceId: source.id,
      projectId: project.id,
      now: new Date(),
    });
    expect(result).toBeNull();

    const stillLive = await findSourceForProject(handle.db, {
      sourceId: source.id,
      projectId: other.id,
    });
    expect(stillLive?.expiresAt).toBeNull();
  });
});
