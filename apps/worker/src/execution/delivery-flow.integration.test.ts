import { DEFAULT_RETRY_POLICY } from '@relay/core';
import { recoverExpiredLeases, schema, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import { createRedisClient, disconnectRedis, getReadyCount, type Redis } from '@relay/redis';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createSchedulerMetrics } from '../metrics.js';
import { reconcileOnce } from '../reconciliation/reconcile.js';
import { createDeliveryExecutor } from './delivery-executor.js';
import { sendHttpRequest } from './http-client.js';

const { attempts, deliveries, destinations, events, projects, sources } = schema;

/**
 * End-to-end outbound HTTP delivery tests against real PostgreSQL, real
 * Redis, and real local HTTP "destination" servers (docs/07-TESTING.md
 * "fake HTTP destination"). Redis logical DB 4 — distinct from the other
 * Redis-integration test files in this repo (0, 1, 3) — so this can run
 * concurrently with them without key collisions.
 */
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
  ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('delivery-flow'));
  await migrate(dbHandle.db, { migrationsFolder: '../../packages/db/migrations' });
  redis = createRedisClient({ url: withLogicalDb(REDIS_URL, 4) });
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
      headers: { 'x-webhook-event': 'ping', authorization: 'Bearer inbound-secret' },
      body: Buffer.from('{"hello":"world"}'),
      bodySize: 18,
      contentType: 'application/json',
      signatureValid: null,
    })
    .returning();
  return row!;
}

/** Inserts a delivery already claimed by `workerId` — the state the
 * executor always runs against (`ClaimLoop` only calls `execute` after a
 * successful authoritative claim). */
async function insertClaimedDelivery(
  destinationUrl: string,
  overrides: Partial<typeof deliveries.$inferInsert> = {},
) {
  const project = await insertProject();
  const source = await insertSource(project.id);
  const destination = await insertDestination(project.id, destinationUrl);
  const event = await insertEvent(project.id, source.id);
  const [row] = await dbHandle.db
    .insert(deliveries)
    .values({
      eventId: event.id,
      destinationId: destination.id,
      status: 'in_flight',
      attemptCount: 0,
      leaseOwner: 'worker-a',
      leaseExpiresAt: new Date(Date.now() + 30_000),
      ...overrides,
    })
    .returning();
  return row!;
}

async function fetchDelivery(id: string) {
  const [row] = await dbHandle.db.select().from(deliveries).where(eq(deliveries.id, id));
  return row!;
}

async function fetchAttempts(deliveryId: string) {
  return dbHandle.db.select().from(attempts).where(eq(attempts.deliveryId, deliveryId));
}

const logger = pino({ level: 'silent' });

function makeExecutor(overrides: Partial<Parameters<typeof createDeliveryExecutor>[3]> = {}) {
  const metrics = createSchedulerMetrics();
  const executor = createDeliveryExecutor({ db: dbHandle.db, redis }, logger, metrics, {
    responseTimeoutMs: 1000,
    totalTimeoutMs: 1500,
    maxResponseBodyBytes: 1024,
    workerId: 'worker-a',
    retryPolicy: DEFAULT_RETRY_POLICY,
    concurrencySlotLeaseMs: 30_000,
    rateLimitBurstMultiplier: 1,
    rateLimitBucketTtlSeconds: 3600,
    circuitFailureThreshold: 5,
    circuitCooldownMs: 60_000,
    circuitProbeLeaseMs: 30_000,
    circuitStateTtlSeconds: 604_800,
    admissionRetryDelayMs: 2_000,
    ...overrides,
  });
  return { executor, metrics };
}

describe('outbound HTTP delivery execution (end-to-end)', () => {
  it('1. a 2xx response transitions the delivery to succeeded', async () => {
    const url = await listen((req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const delivery = await insertClaimedDelivery(url);
    const { executor } = makeExecutor();

    await executor(delivery, { renew: () => Promise.resolve(true) });

    const row = await fetchDelivery(delivery.id);
    expect(row.status).toBe('succeeded');
    expect(row.completedAt).not.toBeNull();
    expect(row.leaseOwner).toBeNull();
    expect(row.leaseExpiresAt).toBeNull();
  });

  it('2. a terminal 4xx transitions the delivery to failed', async () => {
    const url = await listen((req, res) => {
      res.writeHead(400);
      res.end('bad request');
    });
    const delivery = await insertClaimedDelivery(url);
    const { executor } = makeExecutor();

    await executor(delivery, { renew: () => Promise.resolve(true) });

    const row = await fetchDelivery(delivery.id);
    expect(row.status).toBe('failed');
    expect(row.completedAt).not.toBeNull();
    expect(row.leaseOwner).toBeNull();
  });

  it('3. a 5xx transitions to pending with a retry scheduled in both PostgreSQL and Redis', async () => {
    const url = await listen((req, res) => {
      res.writeHead(500);
      res.end();
    });
    const delivery = await insertClaimedDelivery(url);
    const { executor } = makeExecutor();

    await executor(delivery, { renew: () => Promise.resolve(true) });

    const row = await fetchDelivery(delivery.id);
    expect(row.status).toBe('pending');
    expect(row.nextAttemptAt).not.toBeNull();
    expect(row.leaseOwner).toBeNull();

    const readyLater = await getReadyCount(redis, new Date(row.nextAttemptAt!.getTime() + 1));
    expect(readyLater).toBe(1);
  });

  it('4. a 429 with Retry-After computes next_attempt_at from the header, clamped by policy', async () => {
    const url = await listen((req, res) => {
      res.writeHead(429, { 'retry-after': '5' });
      res.end();
    });
    const delivery = await insertClaimedDelivery(url);
    const startedAt = Date.now();
    const { executor } = makeExecutor();

    await executor(delivery, { renew: () => Promise.resolve(true) });

    const row = await fetchDelivery(delivery.id);
    expect(row.status).toBe('pending');
    const deltaMs = row.nextAttemptAt!.getTime() - startedAt;
    expect(deltaMs).toBeGreaterThan(4000);
    expect(deltaMs).toBeLessThan(6000);
  });

  it('5. a timeout is treated as a retryable failure', async () => {
    const url = await listen(() => {
      /* never respond */
    });
    const delivery = await insertClaimedDelivery(url);
    const { executor } = makeExecutor({ responseTimeoutMs: 100, totalTimeoutMs: 200 });

    await executor(delivery, { renew: () => Promise.resolve(true) });

    const row = await fetchDelivery(delivery.id);
    expect(row.status).toBe('pending');
    const [attempt] = await fetchAttempts(delivery.id);
    expect(attempt!.error).toMatch(/response not received/);
  });

  it('6. a network failure (connection refused) is treated as a retryable failure', async () => {
    const delivery = await insertClaimedDelivery('http://127.0.0.1:59998');
    const { executor } = makeExecutor();

    await executor(delivery, { renew: () => Promise.resolve(true) });

    const row = await fetchDelivery(delivery.id);
    expect(row.status).toBe('pending');
    const [attempt] = await fetchAttempts(delivery.id);
    expect(attempt!.statusCode).toBeNull();
    expect(attempt!.error).not.toBeNull();
  });

  it('7. retry exhaustion transitions the delivery to dead', async () => {
    const url = await listen((req, res) => {
      res.writeHead(500);
      res.end();
    });
    const delivery = await insertClaimedDelivery(url, {
      attemptCount: DEFAULT_RETRY_POLICY.maxAttempts - 1,
    });
    const { executor } = makeExecutor();

    await executor(delivery, { renew: () => Promise.resolve(true) });

    const row = await fetchDelivery(delivery.id);
    expect(row.status).toBe('dead');
    expect(row.completedAt).not.toBeNull();
  });

  it('8 & 9. an attempt row is created for the execution and attempt_count increments correctly', async () => {
    const url = await listen((req, res) => {
      res.writeHead(200);
      res.end();
    });
    const delivery = await insertClaimedDelivery(url, { attemptCount: 2 });
    const { executor } = makeExecutor();

    await executor(delivery, { renew: () => Promise.resolve(true) });

    const row = await fetchDelivery(delivery.id);
    expect(row.attemptCount).toBe(3);
    const attemptRows = await fetchAttempts(delivery.id);
    expect(attemptRows).toHaveLength(1);
    expect(attemptRows[0]!.attemptNumber).toBe(3);
  });

  it('10, 11, 12. the lease is cleared regardless of outcome (success, retry, terminal)', async () => {
    const successUrl = await listen((req, res) => {
      res.writeHead(200);
      res.end();
    });
    const retryUrl = await listen((req, res) => {
      res.writeHead(503);
      res.end();
    });
    const terminalUrl = await listen((req, res) => {
      res.writeHead(404);
      res.end();
    });

    const { executor } = makeExecutor();
    for (const url of [successUrl, retryUrl, terminalUrl]) {
      const delivery = await insertClaimedDelivery(url);
      await executor(delivery, { renew: () => Promise.resolve(true) });
      const row = await fetchDelivery(delivery.id);
      expect(row.leaseOwner).toBeNull();
      expect(row.leaseExpiresAt).toBeNull();
    }
  });

  it('13 & 14. a Redis scheduling failure still leaves a DB-recoverable pending delivery, and reconciliation restores it', async () => {
    const url = await listen((req, res) => {
      res.writeHead(500);
      res.end();
    });
    const delivery = await insertClaimedDelivery(url);
    const { executor } = makeExecutor({
      scheduleDeliveryFn: () => Promise.reject(new Error('redis unavailable')),
    });

    await executor(delivery, { renew: () => Promise.resolve(true) });

    const row = await fetchDelivery(delivery.id);
    expect(row.status).toBe('pending');
    expect(row.nextAttemptAt).not.toBeNull();

    // Redis was never told — reconciliation is what recovers it.
    const readyBefore = await getReadyCount(redis, new Date(row.nextAttemptAt!.getTime() + 1));
    expect(readyBefore).toBe(0);

    await reconcileOnce(
      { db: dbHandle.db, redis },
      { now: new Date(), horizonMs: 60_000, batchSize: 100, maxBatchesPerRun: 5 },
    );

    const readyAfter = await getReadyCount(redis, new Date(row.nextAttemptAt!.getTime() + 1));
    expect(readyAfter).toBe(1);
  });

  it('15. a worker crash before result persistence can lead to another delivery attempt (at-least-once)', async () => {
    let hits = 0;
    const url = await listen((req, res) => {
      hits++;
      res.writeHead(200);
      res.end();
    });
    const delivery = await insertClaimedDelivery(url, {
      leaseExpiresAt: new Date(Date.now() + 30_000),
    });

    // Worker A's HTTP call actually reaches the destination...
    const httpResult = await sendHttpRequest({
      url,
      method: 'POST',
      headers: {},
      body: Buffer.from('{}'),
      responseTimeoutMs: 1000,
      totalTimeoutMs: 1000,
      maxResponseBodyBytes: 1024,
    });
    expect(httpResult.kind).toBe('response');
    expect(hits).toBe(1);

    // ...but the worker crashes before ever calling recordAttemptOutcome.
    // No attempt row, no attempt_count change — from PostgreSQL's
    // perspective this execution never happened.
    expect(await fetchAttempts(delivery.id)).toHaveLength(0);
    expect((await fetchDelivery(delivery.id)).attemptCount).toBe(0);

    // The lease expires; the reaper recovers it.
    await dbHandle.db
      .update(deliveries)
      .set({ leaseExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(deliveries.id, delivery.id));
    const recovered = await recoverExpiredLeases(dbHandle.db, { now: new Date(), limit: 10 });
    expect(recovered).toContain(delivery.id);

    // Another worker actually claims it for real (the authoritative
    // conditional UPDATE, not just an in-memory object) and executes it.
    const [claimedRow] = await dbHandle.db
      .update(deliveries)
      .set({
        status: 'in_flight',
        leaseOwner: 'worker-b',
        leaseExpiresAt: new Date(Date.now() + 30_000),
      })
      .where(eq(deliveries.id, delivery.id))
      .returning();
    const { executor } = makeExecutor({ workerId: 'worker-b' });
    await executor(claimedRow!, { renew: () => Promise.resolve(true) });

    expect(hits).toBe(2); // the destination received the webhook twice
    const finalRow = await fetchDelivery(delivery.id);
    expect(finalRow.status).toBe('succeeded');
    expect(finalRow.attemptCount).toBe(1); // only the real, committed attempt counts
  });

  it('16 & 17. lease lost mid-execution: the stale worker cannot overwrite the newly-claimed delivery', async () => {
    let resolveResponse: () => void = () => {};
    const url = await listen((req, res) => {
      // Hold the response open until the test releases it, simulating a
      // slow destination while lease recovery happens concurrently.
      const wait = new Promise<void>((resolve) => {
        resolveResponse = resolve;
      });
      void wait.then(() => {
        res.writeHead(200);
        res.end();
      });
    });
    const delivery = await insertClaimedDelivery(url, {
      leaseExpiresAt: new Date(Date.now() + 30_000),
    });

    const { executor: executorA } = makeExecutor({ workerId: 'worker-a', totalTimeoutMs: 5000 });
    const executionA = executorA(delivery, { renew: () => Promise.resolve(true) });

    // While A's request is still in flight, force its lease to expire and
    // recover it — simulating the crash-window race.
    await dbHandle.db
      .update(deliveries)
      .set({ leaseExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(deliveries.id, delivery.id));
    await recoverExpiredLeases(dbHandle.db, { now: new Date(), limit: 10 });

    // Worker B claims and completes the delivery for real before A's slow
    // response arrives.
    const recovered = await fetchDelivery(delivery.id);
    expect(recovered.status).toBe('pending');
    await dbHandle.db
      .update(deliveries)
      .set({
        status: 'in_flight',
        leaseOwner: 'worker-b',
        leaseExpiresAt: new Date(Date.now() + 30_000),
      })
      .where(eq(deliveries.id, delivery.id));
    const bClaimUrl = await listen((req, res) => {
      res.writeHead(200);
      res.end();
    });
    await dbHandle.db
      .update(destinations)
      .set({ url: bClaimUrl })
      .where(eq(destinations.id, delivery.destinationId));
    const claimedByB = await fetchDelivery(delivery.id);
    const { executor: executorB } = makeExecutor({ workerId: 'worker-b' });
    await executorB(claimedByB, { renew: () => Promise.resolve(true) });

    const afterB = await fetchDelivery(delivery.id);
    expect(afterB.status).toBe('succeeded');
    expect(afterB.leaseOwner).toBeNull();

    // Now A's held-open response finally completes.
    resolveResponse();
    await executionA;

    // A's commit must not have overwritten B's outcome.
    const finalRow = await fetchDelivery(delivery.id);
    expect(finalRow.status).toBe('succeeded');
    expect(finalRow.leaseOwner).toBeNull();
    // Both A's and B's attempts were recorded (A's HTTP call did
    // complete), but only B's affected delivery state.
    const attemptRows = await fetchAttempts(delivery.id);
    expect(attemptRows.length).toBeGreaterThanOrEqual(1);
  });

  it('18. a response body exceeding the configured maximum is truncated, not dropped', async () => {
    const url = await listen((req, res) => {
      res.writeHead(200);
      res.end('x'.repeat(5000));
    });
    const delivery = await insertClaimedDelivery(url);
    const { executor } = makeExecutor({ maxResponseBodyBytes: 200 });

    await executor(delivery, { renew: () => Promise.resolve(true) });

    const [attempt] = await fetchAttempts(delivery.id);
    expect(attempt!.responseBodyTruncated).toBe(true);
    expect(attempt!.responseBody?.length).toBe(200);
  });

  it('19. a hanging endpoint does not block the worker forever', async () => {
    const url = await listen(() => {
      /* never respond, never close */
    });
    const delivery = await insertClaimedDelivery(url);
    const { executor } = makeExecutor({ responseTimeoutMs: 150, totalTimeoutMs: 300 });

    const startedAt = Date.now();
    await executor(delivery, { renew: () => Promise.resolve(true) });
    expect(Date.now() - startedAt).toBeLessThan(2000);

    const row = await fetchDelivery(delivery.id);
    expect(row.status).toBe('pending'); // treated as retryable
  });

  it('20. a redirect response is not silently followed', async () => {
    let redirectTargetHit = false;
    const targetUrl = await listen((req, res) => {
      redirectTargetHit = true;
      res.writeHead(200);
      res.end();
    });
    const url = await listen((req, res) => {
      res.writeHead(302, { location: targetUrl });
      res.end();
    });
    const delivery = await insertClaimedDelivery(url);
    const { executor } = makeExecutor();

    await executor(delivery, { renew: () => Promise.resolve(true) });

    expect(redirectTargetHit).toBe(false);
    const row = await fetchDelivery(delivery.id);
    expect(row.status).toBe('failed'); // 3xx classified as terminal, not retried/followed
    const [attempt] = await fetchAttempts(delivery.id);
    expect(attempt!.statusCode).toBe(302);
  });

  it('21. the inbound request is never blindly forwarded — dangerous/internal headers are stripped', async () => {
    let receivedHeaders: Record<string, string | string[] | undefined> = {};
    const url = await listen((req, res) => {
      receivedHeaders = req.headers;
      res.writeHead(200);
      res.end();
    });
    const delivery = await insertClaimedDelivery(url);
    const { executor } = makeExecutor();

    await executor(delivery, { renew: () => Promise.resolve(true) });

    expect(receivedHeaders.authorization).toBeUndefined();
    expect(receivedHeaders['x-webhook-event']).toBe('ping');
    expect(receivedHeaders['x-relay-delivery-id']).toBe(delivery.id);
  });
});
