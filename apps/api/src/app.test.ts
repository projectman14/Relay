import { closeDb, createDb, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import { createRedisClient, disconnectRedis, type Redis } from '@relay/redis';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from './app.js';
import type { Env } from './env.js';

const testEnv: Env = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent' as Env['LOG_LEVEL'],
  API_HOST: '127.0.0.1',
  API_PORT: 0,
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  REDIS_URL: 'redis://localhost:6379',
  ENCRYPTION_KEY: 'test-key',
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
};

describe('GET /healthz', () => {
  it('returns ok without touching dependencies', async () => {
    const db = { pool: {} } as never;
    const redis = {} as never;

    const app = await buildApp({ env: testEnv, db, redis });
    const response = await app.inject({ method: 'GET', url: '/healthz' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });

    await app.close();
  });
});

// /readyz exercises real PostgreSQL/Redis connectivity — infrastructure
// semantics belong in integration tests, not unit tests with mocked
// infrastructure (docs/07-TESTING.md).
describe('GET /readyz', () => {
  const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

  function withLogicalDb(url: string, db: number): string {
    const parsed = new URL(url);
    parsed.pathname = `/${db}`;
    return parsed.toString();
  }

  let dbHandle: RelayDbHandle;
  let teardownDb: () => Promise<void>;
  let redis: Redis;

  beforeAll(async () => {
    // Logical DB 9 — used elsewhere only by
    // packages/redis/src/auth-rate-limiter.test.ts (disjoint `ip:`/
    // `prefix:` namespace; /readyz never touches those keys) and, in a
    // different package/process, apps/worker's shutdown-drain
    // integration test — the same low-risk cross-package sharing this
    // repo's fully-committed 0-15 logical DB inventory already relies on
    // elsewhere (e.g. DB 7 shared between apps/api's events test and
    // apps/worker's destination-isolation test).
    ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('app-readyz'));
    await migrate(dbHandle.db, { migrationsFolder: '../../packages/db/migrations' });
    redis = createRedisClient({ url: withLogicalDb(REDIS_URL, 9) });
  }, 30_000);

  afterAll(async () => {
    disconnectRedis(redis);
    await teardownDb();
  });

  it('returns 200 ready when both PostgreSQL and Redis are reachable', async () => {
    const app = await buildApp({ env: testEnv, db: dbHandle, redis });
    try {
      const response = await app.inject({ method: 'GET', url: '/readyz' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        status: 'ready',
        dependencies: { postgres: 'up', redis: 'up' },
      });
    } finally {
      await app.close();
    }
  });

  it('PostgreSQL healthy + Redis unavailable: still returns 200 ready, with redis reported down — matches the documented architecture (ingestion durability never depends on Redis)', async () => {
    const unreachableRedis = createRedisClient({ url: 'redis://127.0.0.1:59993/0' });
    const app = await buildApp({ env: testEnv, db: dbHandle, redis: unreachableRedis });
    try {
      const response = await app.inject({ method: 'GET', url: '/readyz' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        status: 'ready',
        dependencies: { postgres: 'up', redis: 'down' },
      });
    } finally {
      await app.close();
      disconnectRedis(unreachableRedis);
    }
  });

  it('PostgreSQL unavailable: returns 503 not-ready regardless of Redis', async () => {
    const unreachableUrl = new URL(
      process.env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5432/relay',
    );
    unreachableUrl.port = '1';
    const brokenDb = createDb({ url: unreachableUrl.toString(), maxConnections: 1 });

    const app = await buildApp({ env: testEnv, db: brokenDb, redis });
    try {
      const response = await app.inject({ method: 'GET', url: '/readyz' });
      expect(response.statusCode).toBe(503);
      const body = response.json<{ status: string; dependencies: { postgres: string } }>();
      expect(body.status).toBe('not-ready');
      expect(body.dependencies.postgres).toBe('down');
    } finally {
      await app.close();
      await closeDb(brokenDb);
    }
  });
});
