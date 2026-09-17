/**
 * `startMetricsServer`'s three routes. `/metrics` and the routing/
 * timeout-bounding logic are tested here directly (its actual
 * dependency is the injected `checkReady` function itself — a plain
 * function boundary, not Postgres/Redis, so a stub here is the right
 * unit, not a fake of real infrastructure). The last test closes the
 * loop with real PostgreSQL/Redis via the real `pingDb`/`pingRedis`
 * functions, exactly as `apps/api/src/app.test.ts`'s `/readyz` tests do.
 */

import { closeDb, createDb, pingDb, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import { createRedisClient, disconnectRedis, pingRedis, type Redis } from '@relay/redis';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Server } from 'node:http';
import { collectDefaultMetrics, Counter, Registry } from 'prom-client';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  startMetricsServer,
  stopMetricsServer,
  type CheckWorkerReadiness,
} from './metrics-server.js';

function baseUrl(server: Server): string {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('unexpected address');
  return `http://127.0.0.1:${String(address.port)}`;
}

async function startServer(checkReady: CheckWorkerReadiness, registry = new Registry()) {
  const server = startMetricsServer(registry, checkReady, 0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  return server;
}

let server: Server | null = null;

afterEach(async () => {
  if (server) {
    await stopMetricsServer(server);
    server = null;
  }
});

describe('GET /healthz', () => {
  it('returns 200 while the process is alive, with no dependency check at all', async () => {
    let checkReadyCalls = 0;
    server = await startServer(() => {
      checkReadyCalls++;
      return Promise.resolve({ postgres: true, redis: true });
    });

    const res = await fetch(`${baseUrl(server)}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(checkReadyCalls).toBe(0);
  });

  it('stays 200 even when dependencies are failing — liveness is independent of readiness', async () => {
    server = await startServer(() => Promise.resolve({ postgres: false, redis: false }));

    const res = await fetch(`${baseUrl(server)}/healthz`);
    expect(res.status).toBe(200);
  });
});

describe('GET /readyz', () => {
  it('returns 200 ready when the injected check reports both dependencies up', async () => {
    server = await startServer(() => Promise.resolve({ postgres: true, redis: true }));

    const res = await fetch(`${baseUrl(server)}/readyz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'ready',
      dependencies: { postgres: 'up', redis: 'up' },
    });
  });

  it('returns 503 not-ready when PostgreSQL is reported down, even if Redis is up — the worker needs both', async () => {
    server = await startServer(() => Promise.resolve({ postgres: false, redis: true }));

    const res = await fetch(`${baseUrl(server)}/readyz`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      status: 'not-ready',
      dependencies: { postgres: 'down', redis: 'up' },
    });
  });

  it('returns 503 not-ready when Redis is reported down, even if PostgreSQL is up — unlike the API, the worker cannot execute deliveries without Redis (admission fails closed)', async () => {
    server = await startServer(() => Promise.resolve({ postgres: true, redis: false }));

    const res = await fetch(`${baseUrl(server)}/readyz`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      status: 'not-ready',
      dependencies: { postgres: 'up', redis: 'down' },
    });
  });

  it('bounds a hanging dependency check — never blocks the response indefinitely', async () => {
    server = await startServer(() => new Promise(() => {})); // never resolves

    const startedAt = Date.now();
    const res = await fetch(`${baseUrl(server)}/readyz`);
    const elapsedMs = Date.now() - startedAt;

    expect(res.status).toBe(503);
    expect(elapsedMs).toBeLessThan(3000); // comfortably bounded, not indefinite
  });

  it('returns 503 not-ready if the check function itself rejects', async () => {
    server = await startServer(() => Promise.reject(new Error('boom')));

    const res = await fetch(`${baseUrl(server)}/readyz`);
    expect(res.status).toBe(503);
  });
});

describe('GET /metrics', () => {
  it('exposes both Relay-specific and default Node runtime metrics on the same registry', async () => {
    const registry = new Registry();
    collectDefaultMetrics({ register: registry });
    new Counter({ name: 'relay_test_marker_total', help: 'test', registers: [registry] }).inc();

    server = await startServer(() => Promise.resolve({ postgres: true, redis: true }), registry);

    const res = await fetch(`${baseUrl(server)}/metrics`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('relay_test_marker_total');
    // A default Node process metric — proves collectDefaultMetrics
    // actually registered against this same registry, not a separate one.
    expect(body).toContain('process_cpu_user_seconds_total');
  });
});

describe('unmatched routes', () => {
  it('returns 404 for anything else', async () => {
    server = await startServer(() => Promise.resolve({ postgres: true, redis: true }));
    const res = await fetch(`${baseUrl(server)}/not-a-real-route`);
    expect(res.status).toBe(404);
  });
});

describe('GET /readyz — real PostgreSQL/Redis', () => {
  let dbHandle: RelayDbHandle;
  let teardownDb: () => Promise<void>;
  let redis: Redis;

  beforeAll(async () => {
    ({ handle: dbHandle, teardown: teardownDb } =
      await createIsolatedTestDb('worker-metrics-server'));
    await migrate(dbHandle.db, { migrationsFolder: '../../packages/db/migrations' });
    // Logical DB 9 — see claim-loop-shutdown.integration.test.ts's doc
    // comment for the full reasoning; shared with that file within this
    // package is fine since /readyz here only ever PINGs, never writes
    // scheduling/admission keys that file's drain tests depend on.
    const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
    const parsed = new URL(REDIS_URL);
    parsed.pathname = '/9';
    redis = createRedisClient({ url: parsed.toString() });
  }, 30_000);

  afterAll(async () => {
    disconnectRedis(redis);
    await teardownDb();
  });

  it('reports ready using the real pingDb/pingRedis functions against real infrastructure', async () => {
    server = await startServer(async () => {
      const [postgres, redisOk] = await Promise.all([pingDb(dbHandle), pingRedis(redis)]);
      return { postgres, redis: redisOk };
    });

    const res = await fetch(`${baseUrl(server)}/readyz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'ready',
      dependencies: { postgres: 'up', redis: 'up' },
    });
  });

  it('reports not-ready when PostgreSQL is genuinely unreachable', async () => {
    const unreachableUrl = new URL(
      process.env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5432/relay',
    );
    unreachableUrl.port = '1';
    const brokenDb = createDb({ url: unreachableUrl.toString(), maxConnections: 1 });

    server = await startServer(async () => {
      const [postgres, redisOk] = await Promise.all([pingDb(brokenDb), pingRedis(redis)]);
      return { postgres, redis: redisOk };
    });

    try {
      const res = await fetch(`${baseUrl(server)}/readyz`);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { dependencies: { postgres: string } };
      expect(body.dependencies.postgres).toBe('down');
    } finally {
      await closeDb(brokenDb);
    }
  });
});
