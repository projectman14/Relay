/**
 * Real-PostgreSQL, real-Redis, real-HTTP-destination integration tests
 * for `ClaimLoop`'s graceful-shutdown drain (`stopClaiming()`/`drain()`,
 * docs/11-OPERATIONS.md "Graceful shutdown"). Runs the actual `ClaimLoop`
 * wired to the real `createDeliveryExecutor` — the exact same
 * claim → execute → persist path `apps/worker/src/index.ts` runs — never
 * a placeholder `execute`, so a "delivery finishes and its lease is
 * released" assertion here is proving the real thing, not a stand-in.
 *
 * Redis logical DB 9 — used elsewhere only by
 * `packages/redis/src/auth-rate-limiter.test.ts` (disjoint `ip:`/
 * `prefix:` key namespace, never scheduling/admission keys, and not used
 * by any other `apps/worker` test file), the lowest-overlap choice left
 * in this repo's fully-committed 0-15 logical DB inventory.
 */

import { claimPendingDelivery, renewDeliveryLease, schema, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import {
  claimReadyDeliveries,
  createRedisClient,
  disconnectRedis,
  scheduleDelivery,
  type Redis,
} from '@relay/redis';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createSchedulerMetrics } from '../metrics.js';
import { createDeliveryExecutor } from '../execution/delivery-executor.js';
import { ClaimLoop } from './claim-loop.js';

const { deliveries, destinations, events, projects, sources } = schema;

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

function withLogicalDb(url: string, db: number): string {
  const parsed = new URL(url);
  parsed.pathname = `/${db}`;
  return parsed.toString();
}

let dbHandle: RelayDbHandle;
let teardownDb: () => Promise<void>;
let redis: Redis;
const servers: Server[] = [];

beforeAll(async () => {
  ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('claim-loop-shutdown'));
  await migrate(dbHandle.db, { migrationsFolder: '../../packages/db/migrations' });
  redis = createRedisClient({ url: withLogicalDb(REDIS_URL, 9) });
}, 30_000);

afterAll(async () => {
  disconnectRedis(redis);
  await teardownDb();
});

afterEach(async () => {
  await redis.flushdb();
  await dbHandle.pool.query(
    'TRUNCATE TABLE attempts, deliveries, events, destinations, sources, projects CASCADE;',
  );
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
});

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

function listen(handler: Handler): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('unexpected address');
      resolve(`http://127.0.0.1:${String(address.port)}`);
    });
  });
}

function fakeUlid(): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const bytes = randomBytes(26);
  let out = '';
  for (let i = 0; i < 26; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
}

async function insertProject() {
  const [row] = await dbHandle.db.insert(projects).values({ name: 'p' }).returning();
  return row!;
}
async function insertSource(projectId: string) {
  const [row] = await dbHandle.db
    .insert(sources)
    .values({ projectId, name: 's', provider: 'generic' })
    .returning();
  return row!;
}
async function insertDestination(projectId: string, url: string) {
  const [row] = await dbHandle.db
    .insert(destinations)
    .values({ projectId, name: 'd', url, signingSecretCiphertext: 'c' })
    .returning();
  return row!;
}
async function insertEvent(projectId: string, sourceId: string) {
  const [row] = await dbHandle.db
    .insert(events)
    .values({
      id: fakeUlid(),
      projectId,
      sourceId,
      method: 'POST',
      headers: {},
      body: Buffer.from('{}'),
      bodySize: 2,
      contentType: 'application/json',
      signatureValid: null,
    })
    .returning();
  return row!;
}
async function insertPendingDelivery(projectId: string, sourceId: string, destinationId: string) {
  const event = await insertEvent(projectId, sourceId);
  const now = new Date();
  const [row] = await dbHandle.db
    .insert(deliveries)
    .values({
      eventId: event.id,
      destinationId,
      status: 'pending',
      attemptCount: 0,
      nextAttemptAt: now,
    })
    .returning();
  return row!;
}

async function fetchDelivery(id: string) {
  const [row] = await dbHandle.db.select().from(deliveries).where(eq(deliveries.id, id));
  return row!;
}

const logger = pino({ level: 'silent' });

function makeClaimLoop(overrides: { intervalMs?: number } = {}) {
  const metrics = createSchedulerMetrics();
  const execute = createDeliveryExecutor({ db: dbHandle.db, redis }, logger, metrics, {
    workerId: 'shutdown-test-worker',
    responseTimeoutMs: 5000,
    totalTimeoutMs: 8000,
    maxResponseBodyBytes: 1024,
    concurrencySlotLeaseMs: 30_000,
    rateLimitBurstMultiplier: 1,
    rateLimitBucketTtlSeconds: 3600,
    circuitFailureThreshold: 3,
    circuitCooldownMs: 30_000,
    circuitProbeLeaseMs: 30_000,
    circuitStateTtlSeconds: 604_800,
    admissionRetryDelayMs: 250,
  });

  const loop = new ClaimLoop({ db: dbHandle.db, redis }, logger, metrics, {
    workerId: 'shutdown-test-worker',
    intervalMs: overrides.intervalMs ?? 50,
    batchSize: 10,
    leaseDurationMs: 30_000,
    renewalIntervalMs: 5_000,
    execute,
    claimCandidatesFn: claimReadyDeliveries,
    claimDeliveryFn: claimPendingDelivery,
    renewLeaseFn: renewDeliveryLease,
  });
  return loop;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitUntil: condition not met within ${String(timeoutMs)}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('ClaimLoop graceful shutdown (end-to-end)', () => {
  it('drains an in-flight delivery to completion: no new claims after shutdown starts, the request finishes, its result is persisted, and shutdown completes', async () => {
    let requestReceived = false;
    let resolveHold: () => void = () => {};
    const url = await listen((req, res) => {
      requestReceived = true;
      void new Promise<void>((resolve) => {
        resolveHold = resolve;
      }).then(() => {
        res.writeHead(200);
        res.end();
      });
    });

    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id, url);
    const inFlightDelivery = await insertPendingDelivery(project.id, source.id, destination.id);
    await scheduleDelivery(redis, inFlightDelivery.id, inFlightDelivery.nextAttemptAt!);

    const loop = makeClaimLoop();
    loop.start();

    // Wait for the real claim loop to actually claim it and the HTTP
    // request to genuinely reach the destination server.
    await waitUntil(() => requestReceived);
    expect((await fetchDelivery(inFlightDelivery.id)).status).toBe('in_flight');

    // Initiate shutdown while the request is still held open.
    loop.stopClaiming();

    // A delivery scheduled AFTER shutdown began must never be claimed.
    const lateDelivery = await insertPendingDelivery(project.id, source.id, destination.id);
    await scheduleDelivery(redis, lateDelivery.id, lateDelivery.nextAttemptAt!);

    const drainPromise = loop.drain(10_000);

    // Let the original request complete naturally, comfortably inside
    // the drain bound.
    await new Promise((resolve) => setTimeout(resolve, 100));
    resolveHold();

    const drained = await drainPromise;
    expect(drained).toBe(true);

    // The result was persisted normally — a real HTTP 200 succeeds the
    // delivery, exactly like any ordinary (non-shutdown) execution.
    const finished = await fetchDelivery(inFlightDelivery.id);
    expect(finished.status).toBe('succeeded');
    expect(finished.leaseOwner).toBeNull();

    // No new claim happened after stopClaiming(), even though a
    // schedulable candidate existed in Redis the whole time.
    expect((await fetchDelivery(lateDelivery.id)).status).toBe('pending');

    loop.stop();
  }, 15_000);

  it('bounded shutdown: exits after the configured timeout rather than hanging when in-flight work never completes, leaving the lease for reaper recovery', async () => {
    let requestReceived = false;
    const url = await listen((_req, _res) => {
      requestReceived = true;
      // Deliberately never respond — the request hangs forever from the
      // destination's side (the executor's own totalTimeoutMs is set
      // well above this test's drain bound so it doesn't interfere).
    });

    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id, url);
    const delivery = await insertPendingDelivery(project.id, source.id, destination.id);
    await scheduleDelivery(redis, delivery.id, delivery.nextAttemptAt!);

    const loop = makeClaimLoop();
    loop.start();

    await waitUntil(() => requestReceived);
    expect((await fetchDelivery(delivery.id)).status).toBe('in_flight');

    loop.stopClaiming();
    const startedAt = Date.now();
    const drained = await loop.drain(500);
    const elapsedMs = Date.now() - startedAt;

    expect(drained).toBe(false);
    // Bounded — returns at (not long after) the configured timeout,
    // never hanging indefinitely for the still-hung request.
    expect(elapsedMs).toBeLessThan(3000);

    // Still in_flight — drain() never force-transitions PostgreSQL
    // state. The existing lease-expiry/reaper mechanism (unchanged by
    // this PR) remains the safety net: the row still carries a real
    // lease_owner/lease_expires_at, exactly what `recoverExpiredLeases`
    // already knows how to recover once it expires.
    const stillRunning = await fetchDelivery(delivery.id);
    expect(stillRunning.status).toBe('in_flight');
    expect(stillRunning.leaseOwner).not.toBeNull();
    expect(stillRunning.leaseExpiresAt).not.toBeNull();

    // The documented fallback: stop() force-stops the renewal loop so
    // the process can proceed to close its dependencies. It does not
    // touch PostgreSQL state either — the lease is simply left to
    // expire on its own and be recovered normally.
    loop.stop();
    expect(loop.activeLeaseCount).toBe(0);
  }, 15_000);
});
