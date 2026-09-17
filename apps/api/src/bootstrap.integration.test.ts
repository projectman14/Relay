/**
 * Real-PostgreSQL, real-Redis, real-Fastify-app integration tests for the
 * fresh-installation bootstrap path (`./bootstrap.ts`). The point of this
 * file is not "the script inserted rows" — it's the full chain:
 *
 *   runBootstrap -> generated API key -> real Authorization: Bearer
 *   header -> requireAuth -> an authenticated management endpoint
 *   actually returns data
 *
 * `runBootstrap` is called directly (not spawned as a subprocess) since
 * its CLI wrapper (`main()` in `./bootstrap.ts`) only adds `process.exit`
 * and console formatting around it — calling `process.exit` from inside
 * a test would kill the test runner, so `runBootstrap` is the seam this
 * suite exercises, exactly as `bootstrap.ts` itself does. Nothing about
 * authentication is faked: every request goes through the same
 * `buildApp`/`app.inject`/`requireAuth` path every other route-level
 * integration test in this package uses.
 */

import { schema, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import { createRedisClient, disconnectRedis, type Redis } from '@relay/redis';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from './app.js';
import { runBootstrap } from './bootstrap.js';
import type { Env } from './env.js';

const { apiKeys, projects } = schema;

interface ErrorBody {
  error: { code: string; message: string; requestId: string };
}

interface ListKeysBody {
  keys: { id: string; name: string }[];
}

const ENCRYPTION_KEY = 'test-encryption-key-for-bootstrap-tests';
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
    // Bootstrap plus a handful of authenticated follow-up requests per
    // test, well under the default rate limit — no override needed, but
    // kept generous for defensive headroom against the burst multiplier
    // sources/destinations/api-keys tests already establish as the norm.
    AUTH_RATE_LIMIT_PER_SECOND: 5,
    AUTH_RATE_LIMIT_BURST_MULTIPLIER: 200,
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
  ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('bootstrap'));
  await migrate(dbHandle.db, { migrationsFolder: MIGRATIONS_FOLDER });
  // Logical DB 1 is used elsewhere only by apps/worker's reconciliation
  // tests (disjoint delivery-scheduling key namespace, different
  // package/process) — no other apps/api integration test uses it (see
  // the full logical-DB inventory this repo's test files already
  // maintain across apps/api, apps/worker, packages/redis).
  redis = createRedisClient({ url: withLogicalDb(REDIS_URL, 1) });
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

beforeEach(async () => {
  await dbHandle.pool.query('TRUNCATE TABLE api_keys, projects CASCADE;');
});

describe('runBootstrap', () => {
  it('creates a project and a usable API key on a fresh database', async () => {
    const result = await runBootstrap(dbHandle.db);

    expect(result.outcome).toBe('bootstrapped');
    if (result.outcome !== 'bootstrapped') throw new Error('unreachable');
    expect(result.projectName).toBe('Default Project');
    expect(result.rawKey).toMatch(/^relay_/);

    const projectRows = await dbHandle.db.select().from(projects);
    expect(projectRows).toHaveLength(1);
    expect(projectRows[0]!.id).toBe(result.projectId);
  });

  it('the generated key authenticates against a real endpoint and is scoped to the bootstrapped project', async () => {
    const result = await runBootstrap(dbHandle.db);
    if (result.outcome !== 'bootstrapped') throw new Error('unreachable');

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${result.rawKey}` },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<ListKeysBody>();
    // Only the bootstrap key itself exists in this project.
    expect(body.keys.map((k) => k.id)).toEqual([result.apiKeyId]);
  });

  it('the bootstrapped key can itself create further API keys — normal lifecycle is unaffected', async () => {
    const result = await runBootstrap(dbHandle.db);
    if (result.outcome !== 'bootstrapped') throw new Error('unreachable');

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${result.rawKey}` },
      payload: { name: 'second key' },
    });
    expect(res.statusCode).toBe(201);
  });

  it('rejects a request with no key exactly as it would before bootstrap ever ran', async () => {
    await runBootstrap(dbHandle.db);

    const res = await app.inject({ method: 'GET', url: '/api/v1/api-keys' });
    expect(res.statusCode).toBe(401);
    expect(res.json<ErrorBody>().error.code).toBe('UNAUTHENTICATED');
  });

  it('never persists the plaintext key — only its hash is stored, and the hash is never returned by the API', async () => {
    const result = await runBootstrap(dbHandle.db);
    if (result.outcome !== 'bootstrapped') throw new Error('unreachable');

    const [row] = await dbHandle.db.select().from(apiKeys);
    expect(row!.keyHash).not.toBe(result.rawKey);
    expect(row!.keyHash.startsWith('relay_')).toBe(false);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${result.rawKey}` },
    });
    const raw = res.payload;
    expect(raw).not.toContain(row!.keyHash);
    expect(raw).not.toContain(result.rawKey);
  });

  it('is idempotent: a second call creates no new project/key and the first key keeps working', async () => {
    const first = await runBootstrap(dbHandle.db);
    if (first.outcome !== 'bootstrapped') throw new Error('unreachable');

    const second = await runBootstrap(dbHandle.db, { projectName: 'Should Not Be Created' });
    expect(second.outcome).toBe('already_bootstrapped');
    if (second.outcome !== 'already_bootstrapped') throw new Error('unreachable');
    expect(second.existingProjectCount).toBe(1);

    const projectRows = await dbHandle.db.select().from(projects);
    expect(projectRows).toHaveLength(1);
    expect(projectRows[0]!.name).toBe('Default Project');

    // The original key from the first call still authenticates.
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${first.rawKey}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it('honors an explicit project/key name override on first bootstrap only', async () => {
    const result = await runBootstrap(dbHandle.db, {
      projectName: 'My Custom Project',
      apiKeyName: 'My Custom Key',
    });
    if (result.outcome !== 'bootstrapped') throw new Error('unreachable');
    expect(result.projectName).toBe('My Custom Project');

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { authorization: `Bearer ${result.rawKey}` },
    });
    const body = res.json<ListKeysBody>();
    expect(body.keys[0]!.name).toBe('My Custom Key');
  });
});
