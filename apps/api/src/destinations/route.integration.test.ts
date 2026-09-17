/**
 * Real-PostgreSQL, real-Redis, real-Fastify-app integration tests for
 * destination management (docs/05-API.md "Destinations", ADR-015):
 * create, list, get, update, soft-delete via `DELETE`, cross-project
 * `sourceId` rejection, URL validation, plus authentication/
 * authorization and secret-handling regression coverage.
 */

import { schema, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import { createRedisClient, disconnectRedis, type Redis } from '@relay/redis';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { hashApiKey } from '../auth.js';
import type { Env } from '../env.js';
import { decryptSecret } from '../secrets.js';

const { apiKeys, deliveries, destinations, events, projects, sources } = schema;

interface ErrorBody {
  error: { code: string; message: string; requestId: string };
}

interface DestinationBody {
  id: string;
  name: string;
  type: string;
  url: string;
  sourceId: string | null;
  maxConcurrency: number;
  rateLimitRps: number | null;
  retryPolicy: Record<string, unknown>;
  circuitState: string;
  disabledAt: string | null;
  createdAt: string;
}

interface ListDestinationsBody {
  destinations: DestinationBody[];
  nextCursor: string | null;
}

const ENCRYPTION_KEY = 'test-encryption-key-for-destinations-tests';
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
  ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('api-destinations'));
  await migrate(dbHandle.db, { migrationsFolder: MIGRATIONS_FOLDER });
  // Logical DB 3 — DB 15 was tried first but genuinely collides with
  // `apps/ws/route.integration.test.ts`, which builds many fresh apps at
  // DB 15 and authenticates each one; since that shares this same
  // package's `ip:<clientIp>` auth-rate-limit key namespace, running
  // both files together measurably exhausted the shared token bucket and
  // produced spurious 429s here. DB 3 is only used by apps/worker's
  // tests, which never touch the auth-rate-limiter key namespace at all
  // (scheduling/lease/destination-admission keys only), so a shared DB
  // number there carries no equivalent risk.
  redis = createRedisClient({ url: withLogicalDb(REDIS_URL, 3) });
  // This file alone makes 40+ authenticated requests against one shared
  // app/rate-limit bucket — well within normal operator usage, but close
  // enough to the default test burst capacity (5/s * 10x = 50 tokens) to
  // occasionally flake under CI/CPU contention that bunches requests
  // together in wall-clock time. None of these tests are testing rate
  // limiting itself (that's `api-keys/route.integration.test.ts`'s
  // dedicated `strictApp`), so give this file's app generous headroom
  // instead of asserting on a coincidental 429.
  app = await buildApp({
    env: testEnv({ AUTH_RATE_LIMIT_BURST_MULTIPLIER: 200 }),
    db: dbHandle,
    redis,
  });
}, 30_000);

afterAll(async () => {
  await app.close();
  disconnectRedis(redis);
  await teardownDb();
});

afterEach(async () => {
  await redis.flushdb();
});

function fakeUlid(): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const bytes = randomBytes(26);
  let out = '';
  for (let i = 0; i < 26; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
}

async function insertProject(name = 'Test Project') {
  const [row] = await dbHandle.db.insert(projects).values({ name }).returning();
  return row!;
}

async function insertApiKey(
  projectId: string,
  overrides: Partial<typeof apiKeys.$inferInsert> = {},
): Promise<{ rawKey: string; id: string }> {
  const rawKey = `relay_test_${randomUUID()}`;
  const [row] = await dbHandle.db
    .insert(apiKeys)
    .values({
      projectId,
      name: 'test key',
      keyHash: hashApiKey(rawKey),
      keyPrefix: rawKey.slice(0, 12),
      ...overrides,
    })
    .returning();
  return { rawKey, id: row!.id };
}

async function insertSource(projectId: string) {
  const [row] = await dbHandle.db
    .insert(sources)
    .values({ projectId, name: 's', provider: 'generic' })
    .returning();
  return row!;
}

async function insertDestination(
  projectId: string,
  overrides: Partial<typeof destinations.$inferInsert> = {},
) {
  const [row] = await dbHandle.db
    .insert(destinations)
    .values({
      projectId,
      name: 'd',
      url: 'https://example.com/hook',
      signingSecretCiphertext: 'c',
      ...overrides,
    })
    .returning();
  return row!;
}

describe('POST /api/v1/destinations', () => {
  it('creates a destination scoped to the authenticated project', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/destinations',
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { name: 'orders-webhook', url: 'https://example.com/hook', signingSecret: 'sec' },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json<DestinationBody>();
    expect(body.name).toBe('orders-webhook');
    expect(body.type).toBe('http');
    expect(body.maxConcurrency).toBe(5);
    expect(body.sourceId).toBeNull();

    const [row] = await dbHandle.db.select().from(destinations).where(eq(destinations.id, body.id));
    expect(row!.projectId).toBe(project.id);
  });

  it('encrypts the signing secret before persistence and decrypts back to the original', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/destinations',
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { name: 'd', url: 'https://example.com', signingSecret: 'super-secret-value' },
    });

    const body = res.json<DestinationBody>();
    const [row] = await dbHandle.db.select().from(destinations).where(eq(destinations.id, body.id));
    expect(row!.signingSecretCiphertext).not.toBe('super-secret-value');
    expect(row!.signingSecretCiphertext).not.toContain('super-secret-value');
    expect(decryptSecret(row!.signingSecretCiphertext, ENCRYPTION_KEY).toString('utf8')).toBe(
      'super-secret-value',
    );
  });

  it('never returns the plaintext or ciphertext secret in the response', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/destinations',
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { name: 'd', url: 'https://example.com', signingSecret: 'super-secret-value' },
    });
    const body = res.json<DestinationBody>();
    const [row] = await dbHandle.db.select().from(destinations).where(eq(destinations.id, body.id));
    expect(res.payload).not.toContain('super-secret-value');
    expect(res.payload).not.toContain(row!.signingSecretCiphertext);
  });

  it('requires a signing secret (schema NOT NULL)', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/destinations',
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { name: 'd', url: 'https://example.com' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('accepts optional maxConcurrency/rateLimitRps/retryPolicy', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/destinations',
      headers: { authorization: `Bearer ${rawKey}` },
      payload: {
        name: 'd',
        url: 'https://example.com',
        signingSecret: 'sec',
        maxConcurrency: 10,
        rateLimitRps: 3,
        retryPolicy: { maxAttempts: 5 },
      },
    });
    const body = res.json<DestinationBody>();
    expect(body.maxConcurrency).toBe(10);
    expect(body.rateLimitRps).toBe(3);
    expect(body.retryPolicy).toEqual({ maxAttempts: 5 });
  });

  it('accepts a sourceId belonging to the same project', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/destinations',
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { name: 'd', url: 'https://example.com', signingSecret: 'sec', sourceId: source.id },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json<DestinationBody>().sourceId).toBe(source.id);
  });

  it('rejects a sourceId belonging to a different project with 422, and creates nothing', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const { rawKey } = await insertApiKey(project.id);
    const foreignSource = await insertSource(other.id);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/destinations',
      headers: { authorization: `Bearer ${rawKey}` },
      payload: {
        name: 'd',
        url: 'https://example.com',
        signingSecret: 'sec',
        sourceId: foreignSource.id,
      },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.code).toBe('SOURCE_NOT_FOUND');

    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/destinations',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(list.json<ListDestinationsBody>().destinations).toHaveLength(0);
  });

  describe('URL validation', () => {
    it('rejects a malformed URL', async () => {
      const project = await insertProject();
      const { rawKey } = await insertApiKey(project.id);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/destinations',
        headers: { authorization: `Bearer ${rawKey}` },
        payload: { name: 'd', url: 'not a url', signingSecret: 'sec' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('rejects a non-http(s) scheme', async () => {
      const project = await insertProject();
      const { rawKey } = await insertApiKey(project.id);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/destinations',
        headers: { authorization: `Bearer ${rawKey}` },
        payload: { name: 'd', url: 'ftp://example.com/hook', signingSecret: 'sec' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('rejects embedded credentials', async () => {
      const project = await insertProject();
      const { rawKey } = await insertApiKey(project.id);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/destinations',
        headers: { authorization: `Bearer ${rawKey}` },
        payload: { name: 'd', url: 'https://user:pass@example.com/hook', signingSecret: 'sec' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('rejects a fragment', async () => {
      const project = await insertProject();
      const { rawKey } = await insertApiKey(project.id);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/destinations',
        headers: { authorization: `Bearer ${rawKey}` },
        payload: { name: 'd', url: 'https://example.com/hook#frag', signingSecret: 'sec' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('accepts a private/loopback URL (no SSRF blocking for self-hosted MVP)', async () => {
      const project = await insertProject();
      const { rawKey } = await insertApiKey(project.id);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/destinations',
        headers: { authorization: `Bearer ${rawKey}` },
        payload: { name: 'd', url: 'http://localhost:3000/hook', signingSecret: 'sec' },
      });
      expect(res.statusCode).toBe(201);
    });
  });

  it('returns 401 without an API key', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/destinations',
      payload: { name: 'd', url: 'https://example.com', signingSecret: 'sec' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 401 with a revoked API key', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id, { revokedAt: new Date() });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/destinations',
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { name: 'd', url: 'https://example.com', signingSecret: 'sec' },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /api/v1/destinations', () => {
  it('lists only the authenticated project’s destinations', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const { rawKey } = await insertApiKey(project.id);
    const mine = await insertDestination(project.id);
    await insertDestination(other.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/destinations',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.json<ListDestinationsBody>().destinations.map((d) => d.id)).toEqual([mine.id]);
  });

  it('filters by sourceId', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const matching = await insertDestination(project.id, { sourceId: source.id });
    await insertDestination(project.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/destinations?sourceId=${source.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    const body = res.json<ListDestinationsBody>();
    expect(body.destinations).toHaveLength(1);
    expect(body.destinations[0]!.id).toBe(matching.id);
  });

  it('paginates with a bounded, capped limit', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    for (let i = 0; i < 5; i++) await insertDestination(project.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/destinations?limit=2',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    const body = res.json<ListDestinationsBody>();
    expect(body.destinations).toHaveLength(2);
    expect(body.nextCursor).not.toBeNull();

    const res2 = await app.inject({
      method: 'GET',
      url: `/api/v1/destinations?limit=2&cursor=${encodeURIComponent(body.nextCursor!)}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    const body2 = res2.json<ListDestinationsBody>();
    const ids1 = new Set(body.destinations.map((d) => d.id));
    for (const d of body2.destinations) expect(ids1.has(d.id)).toBe(false);
  });

  it('rejects a limit above the maximum', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/destinations?limit=101',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(400);
  });

  it('never includes secret ciphertext in the list response', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    await insertDestination(project.id, { signingSecretCiphertext: 'opaque-ciphertext-marker' });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/destinations',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.payload).not.toContain('opaque-ciphertext-marker');
  });

  it('returns 401 without an API key', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/destinations' });
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /api/v1/destinations/:id', () => {
  it('returns the destination when it belongs to the authenticated project', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const destination = await insertDestination(project.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/destinations/${destination.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<DestinationBody>().id).toBe(destination.id);
  });

  it('never includes secret ciphertext in the get response', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const destination = await insertDestination(project.id, {
      signingSecretCiphertext: 'opaque-ciphertext-marker',
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/destinations/${destination.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.payload).not.toContain('opaque-ciphertext-marker');
  });

  it('produces an identical 404 body for cross-project and nonexistent (no existence leak)', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const { rawKey } = await insertApiKey(project.id);
    const foreign = await insertDestination(other.id);

    const [crossProject, nonexistent] = await Promise.all([
      app.inject({
        method: 'GET',
        url: `/api/v1/destinations/${foreign.id}`,
        headers: { authorization: `Bearer ${rawKey}` },
      }),
      app.inject({
        method: 'GET',
        url: `/api/v1/destinations/${randomUUID()}`,
        headers: { authorization: `Bearer ${rawKey}` },
      }),
    ]);
    expect(crossProject.statusCode).toBe(404);
    expect(nonexistent.statusCode).toBe(404);
    expect(crossProject.json<ErrorBody>().error.code).toBe(
      nonexistent.json<ErrorBody>().error.code,
    );
  });

  it('returns 401 without an API key', async () => {
    const project = await insertProject();
    const destination = await insertDestination(project.id);
    const res = await app.inject({ method: 'GET', url: `/api/v1/destinations/${destination.id}` });
    expect(res.statusCode).toBe(401);
  });
});

describe('PATCH /api/v1/destinations/:id', () => {
  it('partially updates the destination', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const destination = await insertDestination(project.id, { name: 'orig' });

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/destinations/${destination.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { name: 'renamed', maxConcurrency: 20 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<DestinationBody>();
    expect(body.name).toBe('renamed');
    expect(body.maxConcurrency).toBe(20);
  });

  it('reassigns sourceId when it belongs to the same project', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const destination = await insertDestination(project.id);
    const source = await insertSource(project.id);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/destinations/${destination.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { sourceId: source.id },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<DestinationBody>().sourceId).toBe(source.id);
  });

  it('rejects reassigning sourceId to a different project’s source with 422, leaving the destination unchanged', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const { rawKey } = await insertApiKey(project.id);
    const destination = await insertDestination(project.id, { name: 'orig' });
    const foreignSource = await insertSource(other.id);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/destinations/${destination.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { name: 'should-not-apply', sourceId: foreignSource.id },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.code).toBe('SOURCE_NOT_FOUND');

    const [row] = await dbHandle.db
      .select()
      .from(destinations)
      .where(eq(destinations.id, destination.id));
    expect(row!.name).toBe('orig');
    expect(row!.sourceId).toBeNull();
  });

  it('re-enables a destination by setting disabledAt to null', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const destination = await insertDestination(project.id, { disabledAt: new Date() });

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/destinations/${destination.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { disabledAt: null },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<DestinationBody>().disabledAt).toBeNull();
  });

  it('rejects an invalid URL', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const destination = await insertDestination(project.id);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/destinations/${destination.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { url: 'not a url' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects an empty request body', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const destination = await insertDestination(project.id);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/destinations/${destination.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 404 for a destination belonging to another project, and never mutates it', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const { rawKey } = await insertApiKey(project.id);
    const foreign = await insertDestination(other.id, { name: 'orig' });

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/destinations/${foreign.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { name: 'hijacked' },
    });
    expect(res.statusCode).toBe(404);

    const [row] = await dbHandle.db
      .select()
      .from(destinations)
      .where(eq(destinations.id, foreign.id));
    expect(row!.name).toBe('orig');
  });

  it('never includes secret ciphertext in the patch response', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const destination = await insertDestination(project.id, {
      signingSecretCiphertext: 'opaque-ciphertext-marker',
    });

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/destinations/${destination.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
      payload: { name: 'renamed' },
    });
    expect(res.payload).not.toContain('opaque-ciphertext-marker');
  });

  it('returns 401 without an API key', async () => {
    const project = await insertProject();
    const destination = await insertDestination(project.id);
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/destinations/${destination.id}`,
      payload: { name: 'x' },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('DELETE /api/v1/destinations/:id (soft delete)', () => {
  it('sets disabledAt rather than removing the row', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const destination = await insertDestination(project.id);

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/destinations/${destination.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<DestinationBody>().disabledAt).not.toBeNull();

    const [row] = await dbHandle.db
      .select()
      .from(destinations)
      .where(eq(destinations.id, destination.id));
    expect(row).toBeDefined();
    expect(row!.disabledAt).not.toBeNull();
  });

  it('succeeds even with existing delivery/attempt history, with no FK violation, and preserves that history', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const [event] = await dbHandle.db
      .insert(events)
      .values({
        id: fakeUlid(),
        projectId: project.id,
        sourceId: source.id,
        method: 'POST',
        headers: {},
        body: Buffer.from('{}'),
        bodySize: 2,
      })
      .returning();
    const [delivery] = await dbHandle.db
      .insert(deliveries)
      .values({
        eventId: event!.id,
        destinationId: destination.id,
        status: 'succeeded',
        completedAt: new Date(),
      })
      .returning();

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/destinations/${destination.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(200);

    const [deliveryRow] = await dbHandle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery!.id));
    expect(deliveryRow).toBeDefined();
    expect(deliveryRow!.destinationId).toBe(destination.id);
  });

  it('returns 404 for a destination belonging to another project, and never mutates it', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const { rawKey } = await insertApiKey(project.id);
    const foreign = await insertDestination(other.id);

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/destinations/${foreign.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(404);

    const [row] = await dbHandle.db
      .select()
      .from(destinations)
      .where(eq(destinations.id, foreign.id));
    expect(row!.disabledAt).toBeNull();
  });

  it('returns 404 for a nonexistent destination', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/destinations/${randomUUID()}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns 401 without an API key', async () => {
    const project = await insertProject();
    const destination = await insertDestination(project.id);
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/destinations/${destination.id}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 401 with a revoked API key', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id, { revokedAt: new Date() });
    const destination = await insertDestination(project.id);
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/destinations/${destination.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(401);
  });
});
