/**
 * Real-PostgreSQL, real-Redis, real-Fastify-app integration tests for the
 * API-key lifecycle (docs/05-API.md "API keys", ADR-011): create, list,
 * revoke, rotate, plus authentication/authorization regression coverage
 * across the other management routes.
 */

import { schema, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import { createRedisClient, disconnectRedis, type Redis } from '@relay/redis';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { hashApiKey } from '../auth.js';
import type { Env } from '../env.js';
import { generateApiKey } from '../key-format.js';

const { apiKeys, projects } = schema;

interface ErrorBody {
  error: { code: string; message: string; requestId: string };
}

interface CreatedKeyBody {
  id: string;
  name: string;
  key: string;
  keyPrefix: string;
  expiresAt: string | null;
  createdAt: string;
}

interface KeyMetadata {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  rotatedTo: string | null;
  status: 'active' | 'revoked' | 'expired';
}

interface ListKeysBody {
  keys: KeyMetadata[];
  nextCursor: string | null;
}

interface RevokeBody {
  id: string;
  status: string;
  revokedAt: string | null;
}

interface RotateBody {
  oldApiKeyId: string;
  oldKeyStatus: string;
  newKey: CreatedKeyBody;
}

const ENCRYPTION_KEY = 'test-encryption-key-for-api-keys-tests';
const MIGRATIONS_FOLDER = '../../packages/db/migrations';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

function withLogicalDb(url: string, db: number): string {
  const parsed = new URL(url);
  parsed.pathname = `/${db}`;
  return parsed.toString();
}

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent' as Env['LOG_LEVEL'],
    API_HOST: '127.0.0.1',
    API_PORT: 0,
    DATABASE_URL: 'unused-buildApp-takes-a-handle-directly',
    REDIS_URL: 'unused-buildApp-takes-a-handle-directly',
    ENCRYPTION_KEY,
    INGEST_MAX_BODY_BYTES: 1024 * 1024,
    TRUST_PROXY: false,
    AUTH_RATE_LIMIT_PER_SECOND: 5,
    AUTH_RATE_LIMIT_BURST_MULTIPLIER: 10,
    AUTH_RATE_LIMIT_BUCKET_TTL_SECONDS: 300,
    WS_HEARTBEAT_INTERVAL_MS: 30_000,
    WS_AUTH_TIMEOUT_MS: 5_000,
    WS_MAX_CONNECTIONS_PER_PROJECT: 50,
    WS_MAX_TOTAL_CONNECTIONS: 500,
    WS_MAX_BUFFERED_BYTES: 1024 * 1024,
    WS_MAX_MESSAGE_BYTES: 4096,
    ...overrides,
  };
}

let dbHandle: RelayDbHandle;
let teardownDb: () => Promise<void>;
let redis: Redis;
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('api-keys'));
  await migrate(dbHandle.db, { migrationsFolder: MIGRATIONS_FOLDER });
  redis = createRedisClient({ url: withLogicalDb(REDIS_URL, 12) });
  app = await buildApp({ env: testEnv(), db: dbHandle, redis });
}, 30_000);

afterAll(async () => {
  await app.close();
  disconnectRedis(redis);
  await teardownDb();
});

afterEach(async () => {
  await redis.flushdb();
});

async function insertProject(name = 'Test Project') {
  const [row] = await dbHandle.db.insert(projects).values({ name }).returning();
  return row!;
}

async function insertApiKey(
  projectId: string,
  overrides: Partial<typeof apiKeys.$inferInsert> = {},
): Promise<{ rawKey: string; id: string }> {
  const { rawKey, keyPrefix } = generateApiKey();
  const [row] = await dbHandle.db
    .insert(apiKeys)
    .values({
      projectId,
      name: 'test key',
      keyHash: hashApiKey(rawKey),
      keyPrefix,
      ...overrides,
    })
    .returning();
  return { rawKey, id: row!.id };
}

describe('POST /api/v1/api-keys', () => {
  it('creates a key scoped to the authenticated project and returns the plaintext secret once', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${authKey}` },
      payload: { name: 'CI deploy key' },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json<CreatedKeyBody>();
    expect(body.key).toMatch(/^relay_/);
    expect(body.name).toBe('CI deploy key');
    expect(body.expiresAt).toBeNull();

    const [row] = await dbHandle.db.select().from(apiKeys).where(eq(apiKeys.id, body.id));
    expect(row!.projectId).toBe(project.id);
    expect(row!.keyHash).toBe(hashApiKey(body.key));
    // The response must never contain the hash under any field name.
    expect(JSON.stringify(body)).not.toContain(row!.keyHash);
  });

  it('ignores a projectId in the request body — project always comes from the bearer key', async () => {
    const project = await insertProject();
    const otherProject = await insertProject('other');
    const { rawKey: authKey } = await insertApiKey(project.id);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${authKey}` },
      payload: { name: 'x', projectId: otherProject.id },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json<CreatedKeyBody>();
    const [row] = await dbHandle.db.select().from(apiKeys).where(eq(apiKeys.id, body.id));
    expect(row!.projectId).toBe(project.id);
  });

  it('accepts an explicit expiresAt', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id);
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${authKey}` },
      payload: { name: 'expiring', expiresAt },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json<CreatedKeyBody>().expiresAt).toBe(expiresAt);
  });

  it('rejects an empty name', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${authKey}` },
      payload: { name: '' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 401 without an API key', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/api-keys',
      payload: { name: 'x' },
    });
    expect(res.statusCode).toBe(401);
    const body = res.json<ErrorBody>();
    expect(body.error.code).toBe('UNAUTHENTICATED');
  });

  it('the created key can itself authenticate immediately', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${authKey}` },
      payload: { name: 'x' },
    });
    const created = createRes.json<CreatedKeyBody>();

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${created.key}` },
    });
    expect(listRes.statusCode).toBe(200);
  });
});

describe('GET /api/v1/api-keys', () => {
  it('returns metadata only, never the hash or a plaintext key', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id, { name: 'primary' });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${authKey}` },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<ListKeysBody>();
    expect(body.keys.length).toBeGreaterThanOrEqual(1);
    for (const key of body.keys) {
      expect(key).not.toHaveProperty('keyHash');
      expect(key).not.toHaveProperty('key');
    }
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(authKey);
  });

  it("never lists another project's keys", async () => {
    const projectA = await insertProject('a');
    const projectB = await insertProject('b');
    await insertApiKey(projectA.id, { name: 'a-key' });
    const { rawKey: keyB } = await insertApiKey(projectB.id, { name: 'b-key' });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${keyB}` },
    });
    const body = res.json<ListKeysBody>();
    expect(body.keys.every((k) => k.name === 'b-key')).toBe(true);
  });

  it('paginates via opaque cursor with no overlap between pages', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id, { name: 'seed' });
    for (let i = 0; i < 5; i++) {
      await insertApiKey(project.id, { name: `k${i}` });
    }

    const res1 = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys?limit=2',
      headers: { authorization: `Bearer ${authKey}` },
    });
    const body1 = res1.json<ListKeysBody>();
    expect(body1.keys).toHaveLength(2);
    expect(body1.nextCursor).not.toBeNull();

    const res2 = await app.inject({
      method: 'GET',
      url: `/api/v1/api-keys?limit=2&cursor=${encodeURIComponent(body1.nextCursor!)}`,
      headers: { authorization: `Bearer ${authKey}` },
    });
    const body2 = res2.json<ListKeysBody>();
    const ids1 = new Set(body1.keys.map((k) => k.id));
    const ids2 = new Set(body2.keys.map((k) => k.id));
    for (const id of ids2) expect(ids1.has(id)).toBe(false);
  });

  it('reports revoked and expired status correctly', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id, { name: 'auth' });
    const { id: revokedId } = await insertApiKey(project.id, {
      name: 'revoked',
      revokedAt: new Date(),
    });
    const { id: expiredId } = await insertApiKey(project.id, {
      name: 'expired',
      expiresAt: new Date(Date.now() - 60_000),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys?limit=100',
      headers: { authorization: `Bearer ${authKey}` },
    });
    const body = res.json<ListKeysBody>();
    expect(body.keys.find((k) => k.id === revokedId)?.status).toBe('revoked');
    expect(body.keys.find((k) => k.id === expiredId)?.status).toBe('expired');
  });
});

describe('POST /api/v1/api-keys/:id/revoke', () => {
  it('revokes a key, after which it can no longer authenticate', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id);
    const { rawKey: targetKey, id: targetId } = await insertApiKey(project.id, {
      name: 'to revoke',
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/api-keys/${targetId}/revoke`,
      headers: { authorization: `Bearer ${authKey}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<RevokeBody>();
    expect(body.status).toBe('revoked');
    expect(body.revokedAt).not.toBeNull();

    const authRes = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${targetKey}` },
    });
    expect(authRes.statusCode).toBe(401);
  });

  it('is idempotent — revoking twice does not move revoked_at and returns 200 both times', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id);
    const { id: targetId } = await insertApiKey(project.id, { name: 'to revoke' });

    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/api-keys/${targetId}/revoke`,
      headers: { authorization: `Bearer ${authKey}` },
    });
    const revokedAt1 = res1.json<RevokeBody>().revokedAt;

    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/api-keys/${targetId}/revoke`,
      headers: { authorization: `Bearer ${authKey}` },
    });
    expect(res2.statusCode).toBe(200);
    expect(res2.json<RevokeBody>().revokedAt).toBe(revokedAt1);
  });

  it('allows self-revocation — the request that revokes a key succeeds using that same key', async () => {
    const project = await insertProject();
    const { rawKey: selfKey, id: selfId } = await insertApiKey(project.id, { name: 'self' });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/api-keys/${selfId}/revoke`,
      headers: { authorization: `Bearer ${selfKey}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<RevokeBody>().status).toBe('revoked');

    // A follow-up request with that now-revoked key fails, as documented.
    const followUp = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${selfKey}` },
    });
    expect(followUp.statusCode).toBe(401);
  });

  it("returns 404 for another project's key, never revoking it", async () => {
    const projectA = await insertProject('a');
    const projectB = await insertProject('b');
    const { rawKey: keyB } = await insertApiKey(projectB.id);
    const { id: targetIdA } = await insertApiKey(projectA.id, { name: 'a-key' });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/api-keys/${targetIdA}/revoke`,
      headers: { authorization: `Bearer ${keyB}` },
    });
    expect(res.statusCode).toBe(404);

    const [row] = await dbHandle.db.select().from(apiKeys).where(eq(apiKeys.id, targetIdA));
    expect(row!.revokedAt).toBeNull();
  });

  it('returns 404 for a nonexistent key id', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/api-keys/${randomUUID()}/revoke`,
      headers: { authorization: `Bearer ${authKey}` },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /api/v1/api-keys/:id/rotate', () => {
  it('creates a new key and leaves the old key active (grace period)', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id);
    const { rawKey: oldKey, id: oldId } = await insertApiKey(project.id, { name: 'rotating' });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/api-keys/${oldId}/rotate`,
      headers: { authorization: `Bearer ${authKey}` },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<RotateBody>();
    expect(body.oldApiKeyId).toBe(oldId);
    expect(body.oldKeyStatus).toBe('active');
    expect(body.newKey.key).toMatch(/^relay_/);
    expect(body.newKey.key).not.toBe(oldKey);

    const [oldRow] = await dbHandle.db.select().from(apiKeys).where(eq(apiKeys.id, oldId));
    expect(oldRow!.revokedAt).toBeNull();
    expect(oldRow!.rotatedTo).toBe(body.newKey.id);

    // Both old and new keys authenticate successfully.
    const oldAuth = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${oldKey}` },
    });
    expect(oldAuth.statusCode).toBe(200);
    const newAuth = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${body.newKey.key}` },
    });
    expect(newAuth.statusCode).toBe(200);
  });

  it('the new key belongs to the same project as the old key', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id);
    const { id: oldId } = await insertApiKey(project.id, { name: 'rotating' });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/api-keys/${oldId}/rotate`,
      headers: { authorization: `Bearer ${authKey}` },
    });
    const body = res.json<RotateBody>();
    const [newRow] = await dbHandle.db.select().from(apiKeys).where(eq(apiKeys.id, body.newKey.id));
    expect(newRow!.projectId).toBe(project.id);
  });

  it("returns 404 rotating another project's key", async () => {
    const projectA = await insertProject('a');
    const projectB = await insertProject('b');
    const { rawKey: keyB } = await insertApiKey(projectB.id);
    const { id: targetIdA } = await insertApiKey(projectA.id, { name: 'a-key' });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/api-keys/${targetIdA}/rotate`,
      headers: { authorization: `Bearer ${keyB}` },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('authentication regression across management routes', () => {
  it('a revoked key cannot access delivery inspection, DLQ, or api-key routes', async () => {
    const project = await insertProject();
    const { rawKey, id } = await insertApiKey(project.id);
    await app.inject({
      method: 'POST',
      url: `/api/v1/api-keys/${id}/revoke`,
      headers: { authorization: `Bearer ${rawKey}` },
    });

    const targets = ['/api/v1/dlq', '/api/v1/api-keys', `/api/v1/deliveries/${randomUUID()}`];
    for (const url of targets) {
      const res = await app.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${rawKey}` },
      });
      expect(res.statusCode).toBe(401);
    }
  });

  it('an expired key cannot authenticate', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id, {
      expiresAt: new Date(Date.now() - 1000),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('unknown, revoked, and expired credentials all produce an identical 401 body', async () => {
    const project = await insertProject();
    const { rawKey: revokedKey, id } = await insertApiKey(project.id);
    await app.inject({
      method: 'POST',
      url: `/api/v1/api-keys/${id}/revoke`,
      headers: { authorization: `Bearer ${revokedKey}` },
    });
    const { rawKey: expiredKey } = await insertApiKey(project.id, {
      expiresAt: new Date(Date.now() - 1000),
    });

    const responses = await Promise.all(
      ['relay_unknown_nope', revokedKey, expiredKey].map((key) =>
        app.inject({
          method: 'GET',
          url: '/api/v1/api-keys',
          headers: { authorization: `Bearer ${key}` },
        }),
      ),
    );
    const bodies = responses.map((r) => r.json<ErrorBody>());
    expect(responses.every((r) => r.statusCode === 401)).toBe(true);
    expect(bodies.every((b) => b.error.code === bodies[0]!.error.code)).toBe(true);
    expect(bodies.every((b) => b.error.message === bodies[0]!.error.message)).toBe(true);
  });
});

describe('authentication rate limiting', () => {
  it('returns 429 with Retry-After once the per-IP bucket is exhausted', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id);

    const strictApp = await buildApp({
      env: testEnv({
        AUTH_RATE_LIMIT_PER_SECOND: 1,
        AUTH_RATE_LIMIT_BURST_MULTIPLIER: 1,
      }),
      db: dbHandle,
      redis,
    });
    try {
      let sawRateLimited = false;
      for (let i = 0; i < 10; i++) {
        const res = await strictApp.inject({
          method: 'GET',
          url: '/api/v1/api-keys',
          headers: { authorization: `Bearer ${authKey}` },
        });
        if (res.statusCode === 429) {
          sawRateLimited = true;
          expect(res.headers['retry-after']).toBeDefined();
          const body = res.json<ErrorBody>();
          expect(body.error.code).toBe('RATE_LIMITED');
          break;
        }
      }
      expect(sawRateLimited).toBe(true);
    } finally {
      await strictApp.close();
    }
  });

  it('rate limiting one key does not block a different, unrelated valid key from a different IP', async () => {
    const project = await insertProject();
    const { rawKey: noisyKey } = await insertApiKey(project.id, { name: 'noisy' });
    const { rawKey: quietKey } = await insertApiKey(project.id, { name: 'quiet' });

    const strictApp = await buildApp({
      env: testEnv({
        AUTH_RATE_LIMIT_PER_SECOND: 1,
        AUTH_RATE_LIMIT_BURST_MULTIPLIER: 1,
      }),
      db: dbHandle,
      redis,
    });
    try {
      // Exhaust the noisy key's ip+prefix buckets from one source IP.
      for (let i = 0; i < 5; i++) {
        await strictApp.inject({
          method: 'GET',
          url: '/api/v1/api-keys',
          headers: { authorization: `Bearer ${noisyKey}` },
          remoteAddress: '10.0.0.1',
        });
      }

      // A distinct key, presented from a distinct IP, is unaffected —
      // neither the `ip:` nor the `prefix:` bucket is shared globally.
      const quietRes = await strictApp.inject({
        method: 'GET',
        url: '/api/v1/api-keys',
        headers: { authorization: `Bearer ${quietKey}` },
        remoteAddress: '10.0.0.2',
      });
      expect(quietRes.statusCode).not.toBe(429);
    } finally {
      await strictApp.close();
    }
  });

  it('exhausting one IP does not block a different IP presenting the same-prefix key set is irrelevant — prefix bucket alone can still block a moved key', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id, { name: 'moved' });

    const strictApp = await buildApp({
      env: testEnv({
        AUTH_RATE_LIMIT_PER_SECOND: 1,
        AUTH_RATE_LIMIT_BURST_MULTIPLIER: 1,
      }),
      db: dbHandle,
      redis,
    });
    try {
      for (let i = 0; i < 5; i++) {
        await strictApp.inject({
          method: 'GET',
          url: '/api/v1/api-keys',
          headers: { authorization: `Bearer ${rawKey}` },
          remoteAddress: '10.0.0.1',
        });
      }

      // Same key, different IP — the ip: bucket is fresh, but the
      // prefix: bucket for this specific key identity is still shared
      // and exhausted, so this is still rate limited.
      const res = await strictApp.inject({
        method: 'GET',
        url: '/api/v1/api-keys',
        headers: { authorization: `Bearer ${rawKey}` },
        remoteAddress: '10.0.0.99',
      });
      expect(res.statusCode).toBe(429);
    } finally {
      await strictApp.close();
    }
  });

  it('never stores a raw API key or its bearer token as a Redis key', async () => {
    const project = await insertProject();
    const { rawKey: authKey } = await insertApiKey(project.id);

    await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${authKey}` },
    });

    const keys = await redis.keys('*');
    for (const key of keys) {
      expect(key).not.toContain(authKey);
    }
  });
});
