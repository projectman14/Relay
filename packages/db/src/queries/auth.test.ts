import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { RelayDbHandle } from '../client.js';
import { apiKeys, projects } from '../schema.js';
import { createIsolatedTestDb } from '../test-support.js';
import {
  createApiKey,
  findActiveApiKeyByHash,
  findApiKeyForProject,
  listApiKeysForProject,
  revokeApiKey,
  rotateApiKey,
} from './auth.js';

/**
 * Real-PostgreSQL tests for the API-key lifecycle queries (ADR-011).
 * `findActiveApiKeyByHash` is the authentication hot path — its
 * revoked/expired exclusion is the correctness-critical property proven
 * here, including boundary behavior and real concurrency.
 */
let handle: RelayDbHandle;
let teardown: () => Promise<void>;

beforeAll(async () => {
  ({ handle, teardown } = await createIsolatedTestDb('auth'));
  await migrate(handle.db, { migrationsFolder: './migrations' });
}, 30_000);

afterAll(async () => {
  await teardown();
});

beforeEach(async () => {
  await handle.pool.query('TRUNCATE TABLE api_keys, projects CASCADE;');
});

async function insertProject(name = 'p') {
  const [row] = await handle.db.insert(projects).values({ name }).returning();
  return row!;
}

function fakeHash(): string {
  return randomUUID().replaceAll('-', '');
}

describe('createApiKey / findActiveApiKeyByHash', () => {
  it('authenticates a freshly created key by its hash', async () => {
    const project = await insertProject();
    const hash = fakeHash();
    const now = new Date();

    const created = await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: hash,
      keyPrefix: 'abc123',
      expiresAt: null,
      now,
    });

    const found = await findActiveApiKeyByHash(handle.db, hash, now);
    expect(found).not.toBeNull();
    expect(found!.id).toBe(created.id);
    expect(found!.projectId).toBe(project.id);
  });

  it('never authenticates by a different hash', async () => {
    const project = await insertProject();
    await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: fakeHash(),
      keyPrefix: 'abc123',
      expiresAt: null,
      now: new Date(),
    });

    const found = await findActiveApiKeyByHash(handle.db, fakeHash());
    expect(found).toBeNull();
  });

  it('excludes a revoked key', async () => {
    const project = await insertProject();
    const hash = fakeHash();
    const key = await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: hash,
      keyPrefix: 'abc123',
      expiresAt: null,
      now: new Date(),
    });
    await revokeApiKey(handle.db, { apiKeyId: key.id, projectId: project.id, now: new Date() });

    expect(await findActiveApiKeyByHash(handle.db, hash)).toBeNull();
  });

  it('a future expiration still authenticates', async () => {
    const project = await insertProject();
    const hash = fakeHash();
    const now = new Date();
    await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: hash,
      keyPrefix: 'abc123',
      expiresAt: new Date(now.getTime() + 60_000),
      now,
    });

    expect(await findActiveApiKeyByHash(handle.db, hash, now)).not.toBeNull();
  });

  it('an expired key does not authenticate', async () => {
    const project = await insertProject();
    const hash = fakeHash();
    const now = new Date();
    await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: hash,
      keyPrefix: 'abc123',
      expiresAt: new Date(now.getTime() - 1000),
      now,
    });

    expect(await findActiveApiKeyByHash(handle.db, hash, now)).toBeNull();
  });

  it('boundary: expires_at exactly equal to now is treated as expired', async () => {
    const project = await insertProject();
    const hash = fakeHash();
    const now = new Date();
    await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: hash,
      keyPrefix: 'abc123',
      expiresAt: now,
      now,
    });

    expect(await findActiveApiKeyByHash(handle.db, hash, now)).toBeNull();
  });

  it('a key with no expiration remains valid far into the future', async () => {
    const project = await insertProject();
    const hash = fakeHash();
    const now = new Date();
    await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: hash,
      keyPrefix: 'abc123',
      expiresAt: null,
      now,
    });

    const farFuture = new Date(now.getTime() + 1000 * 60 * 60 * 24 * 365 * 10);
    expect(await findActiveApiKeyByHash(handle.db, hash, farFuture)).not.toBeNull();
  });

  it('the plaintext key is never stored — only the caller-supplied hash exists in the row', async () => {
    const project = await insertProject();
    const key = await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: fakeHash(),
      keyPrefix: 'abc123',
      expiresAt: null,
      now: new Date(),
    });

    const columns = Object.keys(key);
    expect(columns).not.toContain('key');
    expect(columns).not.toContain('secret');
    expect(columns).not.toContain('rawKey');
  });
});

describe('listApiKeysForProject', () => {
  it("lists only the authenticated project's keys, newest first, paginated", async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    await createApiKey(handle.db, {
      projectId: other.id,
      name: 'not-mine',
      keyHash: fakeHash(),
      keyPrefix: 'zzz',
      expiresAt: null,
      now: new Date(),
    });
    for (let i = 0; i < 3; i++) {
      await createApiKey(handle.db, {
        projectId: project.id,
        name: `key-${String(i)}`,
        keyHash: fakeHash(),
        keyPrefix: `p${String(i)}`,
        expiresAt: null,
        now: new Date(Date.now() + i), // strictly increasing createdAt
      });
    }

    const page1 = await listApiKeysForProject(handle.db, { projectId: project.id, limit: 2 });
    expect(page1).toHaveLength(2);
    expect(page1[0]!.name).toBe('key-2');

    const last = page1[page1.length - 1]!;
    const page2 = await listApiKeysForProject(handle.db, {
      projectId: project.id,
      limit: 2,
      cursor: { createdAt: last.createdAt, id: last.id },
    });
    expect(page2).toHaveLength(1);
    expect(page2[0]!.name).toBe('key-0');
  });
});

describe('findApiKeyForProject', () => {
  it('returns null for a key belonging to another project', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const key = await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: fakeHash(),
      keyPrefix: 'abc123',
      expiresAt: null,
      now: new Date(),
    });

    expect(
      await findApiKeyForProject(handle.db, { apiKeyId: key.id, projectId: other.id }),
    ).toBeNull();
    expect(
      await findApiKeyForProject(handle.db, { apiKeyId: key.id, projectId: project.id }),
    ).not.toBeNull();
  });
});

describe('revokeApiKey', () => {
  it('revokes an active key', async () => {
    const project = await insertProject();
    const key = await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: fakeHash(),
      keyPrefix: 'abc123',
      expiresAt: null,
      now: new Date(),
    });

    const revoked = await revokeApiKey(handle.db, {
      apiKeyId: key.id,
      projectId: project.id,
      now: new Date(),
    });
    expect(revoked).toBe(true);

    const [row] = await handle.db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(row!.revokedAt).not.toBeNull();
  });

  it('revoking twice is idempotent and never moves revoked_at', async () => {
    const project = await insertProject();
    const key = await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: fakeHash(),
      keyPrefix: 'abc123',
      expiresAt: null,
      now: new Date(),
    });

    const firstRevokeAt = new Date();
    const first = await revokeApiKey(handle.db, {
      apiKeyId: key.id,
      projectId: project.id,
      now: firstRevokeAt,
    });
    expect(first).toBe(true);

    const secondRevokeAt = new Date(firstRevokeAt.getTime() + 60_000);
    const second = await revokeApiKey(handle.db, {
      apiKeyId: key.id,
      projectId: project.id,
      now: secondRevokeAt,
    });
    expect(second).toBe(false); // no-op, not an error

    const [row] = await handle.db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(row!.revokedAt!.getTime()).toBe(firstRevokeAt.getTime()); // unchanged, never moved
  });

  it("cannot revoke another project's key", async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const key = await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: fakeHash(),
      keyPrefix: 'abc123',
      expiresAt: null,
      now: new Date(),
    });

    const revoked = await revokeApiKey(handle.db, {
      apiKeyId: key.id,
      projectId: other.id,
      now: new Date(),
    });
    expect(revoked).toBe(false);

    const [row] = await handle.db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(row!.revokedAt).toBeNull();
  });

  it('concurrent revoke calls remain consistent — exactly one reports the real revocation', async () => {
    const project = await insertProject();
    const key = await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: fakeHash(),
      keyPrefix: 'abc123',
      expiresAt: null,
      now: new Date(),
    });

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        revokeApiKey(handle.db, { apiKeyId: key.id, projectId: project.id, now: new Date() }),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);

    const [row] = await handle.db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(row!.revokedAt).not.toBeNull();
  });
});

describe('rotateApiKey', () => {
  it('creates a new key with a different id/hash, same project, and marks the old key rotatedTo', async () => {
    const project = await insertProject();
    const oldKey = await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: fakeHash(),
      keyPrefix: 'old123',
      expiresAt: null,
      now: new Date(),
    });

    const result = await rotateApiKey(handle.db, {
      oldApiKeyId: oldKey.id,
      projectId: project.id,
      newKeyHash: fakeHash(),
      newKeyPrefix: 'new456',
      newName: 'ci',
      newExpiresAt: null,
      now: new Date(),
    });

    expect(result.outcome).toBe('rotated');
    if (result.outcome !== 'rotated') throw new Error('expected rotated');
    expect(result.newKey.id).not.toBe(oldKey.id);
    expect(result.newKey.projectId).toBe(project.id);
    expect(result.newKey.keyPrefix).toBe('new456');

    const [oldRow] = await handle.db.select().from(apiKeys).where(eq(apiKeys.id, oldKey.id));
    expect(oldRow!.rotatedTo).toBe(result.newKey.id);
    // Rotation does NOT revoke the old key — see ADR-011.
    expect(oldRow!.revokedAt).toBeNull();
  });

  it('the old key remains active (authenticates) immediately after rotation', async () => {
    const project = await insertProject();
    const oldHash = fakeHash();
    const oldKey = await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: oldHash,
      keyPrefix: 'old123',
      expiresAt: null,
      now: new Date(),
    });

    await rotateApiKey(handle.db, {
      oldApiKeyId: oldKey.id,
      projectId: project.id,
      newKeyHash: fakeHash(),
      newKeyPrefix: 'new456',
      newName: 'ci',
      newExpiresAt: null,
      now: new Date(),
    });

    expect(await findActiveApiKeyByHash(handle.db, oldHash)).not.toBeNull();
  });

  it("returns not_found for another project's key", async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const key = await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: fakeHash(),
      keyPrefix: 'abc123',
      expiresAt: null,
      now: new Date(),
    });

    const result = await rotateApiKey(handle.db, {
      oldApiKeyId: key.id,
      projectId: other.id,
      newKeyHash: fakeHash(),
      newKeyPrefix: 'new456',
      newName: 'ci',
      newExpiresAt: null,
      now: new Date(),
    });
    expect(result).toEqual({ outcome: 'not_found' });
  });

  it('concurrent rotations of the same key never corrupt metadata — exactly one wins the rotatedTo pointer', async () => {
    const project = await insertProject();
    const key = await createApiKey(handle.db, {
      projectId: project.id,
      name: 'ci',
      keyHash: fakeHash(),
      keyPrefix: 'old123',
      expiresAt: null,
      now: new Date(),
    });

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        rotateApiKey(handle.db, {
          oldApiKeyId: key.id,
          projectId: project.id,
          newKeyHash: fakeHash(),
          newKeyPrefix: 'new',
          newName: 'ci',
          newExpiresAt: null,
          now: new Date(),
        }),
      ),
    );

    // Rotation isn't itself exclusive (each call independently creates a
    // new key), but the old row's rotatedTo must end up as exactly one
    // consistent, valid value — never null, never corrupted.
    const [oldRow] = await handle.db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(oldRow!.rotatedTo).not.toBeNull();
    const newKeyIds = results
      .filter((r): r is { outcome: 'rotated'; newKey: typeof key } => r.outcome === 'rotated')
      .map((r) => r.newKey.id);
    expect(newKeyIds).toContain(oldRow!.rotatedTo);
    expect(new Set(newKeyIds).size).toBe(5); // every rotation produced a distinct key
  });
});
