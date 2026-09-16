/**
 * Real-PostgreSQL, real-Redis, real-HTTP-destination tests proving the
 * delivery executor's WebSocket live-event publication (ADR-012):
 * correct event types/payloads at the correct points, AND — just as
 * importantly — that Redis/publish failures never affect delivery
 * correctness. Uses a real Redis SUBSCRIBE connection (the same
 * `subscribeToDeliveryEvents` `apps/api`'s broadcaster uses) rather than
 * only asserting on injected function calls, per docs/07-TESTING.md
 * "prefer real infrastructure for integration tests." Redis logical DB
 * 14 — distinct from every other suite's DB.
 */

import { DEFAULT_RETRY_POLICY } from '@relay/core';
import { schema, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import {
  createRedisClient,
  disconnectRedis,
  subscribeToDeliveryEvents,
  type DeliveryEventEnvelope,
  type Redis,
} from '@relay/redis';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createSchedulerMetrics } from '../metrics.js';
import { createDeliveryExecutor } from './delivery-executor.js';

const { attempts, deliveries, destinations, events, projects, sources } = schema;

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

function withLogicalDb(url: string, db: number): string {
  const parsed = new URL(url);
  parsed.pathname = `/${db}`;
  return parsed.toString();
}

let dbHandle: RelayDbHandle;
let teardownDb: () => Promise<void>;
let redis: Redis;
let subscriber: Redis;
let received: DeliveryEventEnvelope[];
const servers: Server[] = [];

beforeAll(async () => {
  ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('delivery-events'));
  await migrate(dbHandle.db, { migrationsFolder: '../../packages/db/migrations' });
  redis = createRedisClient({ url: withLogicalDb(REDIS_URL, 14) });
  subscriber = createRedisClient({ url: withLogicalDb(REDIS_URL, 14) });
  await subscriber.connect();
  received = [];
  await subscribeToDeliveryEvents(subscriber, (envelope) => received.push(envelope));
}, 30_000);

afterAll(async () => {
  disconnectRedis(redis);
  disconnectRedis(subscriber);
  await teardownDb();
});

afterEach(async () => {
  received = [];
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
  return { delivery: row!, project, destination, event };
}

async function fetchDelivery(id: string) {
  const [row] = await dbHandle.db.select().from(deliveries).where(eq(deliveries.id, id));
  return row!;
}
async function fetchAttempts(deliveryId: string) {
  return dbHandle.db.select().from(attempts).where(eq(attempts.deliveryId, deliveryId));
}

const logger = pino({ level: 'silent' });

function makeExecutor(
  db: RelayDbHandle['db'],
  redisClient: Redis,
  overrides: Partial<Parameters<typeof createDeliveryExecutor>[3]> = {},
) {
  const metrics = createSchedulerMetrics();
  const executor = createDeliveryExecutor({ db, redis: redisClient }, logger, metrics, {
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

/** Scoped by `deliveryId` rather than trusting global array position/
 * count: this file's fire-and-forget publishes are not guaranteed to
 * have fully drained by the time one test's `afterEach` resets
 * `received`, so a slow/delayed message can otherwise leak into the next
 * test's array under load (observed under the full suite, not in
 * isolation) — filtering by the delivery under test makes each
 * assertion immune to that. */
function eventsFor(deliveryId: string): DeliveryEventEnvelope[] {
  return received.filter((e) => e.event.data.id === deliveryId);
}

async function waitForDeliveryEventCount(
  deliveryId: string,
  count: number,
  timeoutMs = 3000,
): Promise<DeliveryEventEnvelope[]> {
  const start = Date.now();
  let matching = eventsFor(deliveryId);
  while (matching.length < count) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `timed out waiting for ${count} events for ${deliveryId}, got ${matching.length}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    matching = eventsFor(deliveryId);
  }
  return matching;
}

describe('delivery executor WebSocket event publication (end-to-end)', () => {
  it('11 & 12. publishes delivery.in_flight for a claimed delivery, before HTTP execution', async () => {
    const url = await listen((req, res) => {
      res.writeHead(200);
      res.end();
    });
    const { delivery, project } = await insertClaimedDelivery(url);
    const { executor } = makeExecutor(dbHandle.db, redis);

    await executor(delivery, { renew: () => Promise.resolve(true) });
    const events = await waitForDeliveryEventCount(delivery.id, 2); // in_flight, then succeeded

    expect(events[0]!.projectId).toBe(project.id);
    expect(events[0]!.event.type).toBe('delivery.in_flight');
    expect(events[0]!.event.data.id).toBe(delivery.id);
    expect(events[0]!.event.data.status).toBe('in_flight');
  });

  it('13. publishes delivery.succeeded only after the DB commit', async () => {
    const url = await listen((req, res) => {
      res.writeHead(200);
      res.end();
    });
    const { delivery, project, event } = await insertClaimedDelivery(url);
    const { executor } = makeExecutor(dbHandle.db, redis);

    await executor(delivery, { renew: () => Promise.resolve(true) });
    const events = await waitForDeliveryEventCount(delivery.id, 2);

    const row = await fetchDelivery(delivery.id);
    expect(row.status).toBe('succeeded'); // already committed by the time we assert on the event

    const succeeded = events.find((e) => e.event.type === 'delivery.succeeded')!;
    expect(succeeded.projectId).toBe(project.id);
    expect(succeeded.event.data).toEqual({
      id: delivery.id,
      eventId: delivery.eventId,
      sourceId: event.sourceId,
      destinationId: delivery.destinationId,
      status: 'succeeded',
      attemptCount: 1,
    });
  });

  it('14. publishes delivery.failed for a terminal 4xx', async () => {
    const url = await listen((req, res) => {
      res.writeHead(400);
      res.end();
    });
    const { delivery } = await insertClaimedDelivery(url);
    const { executor } = makeExecutor(dbHandle.db, redis);

    await executor(delivery, { renew: () => Promise.resolve(true) });
    const events = await waitForDeliveryEventCount(delivery.id, 2);

    const failed = events.find((e) => e.event.type === 'delivery.failed');
    expect(failed?.event.data.status).toBe('failed');
  });

  it('15. publishes delivery.dead when retries are exhausted', async () => {
    const url = await listen((req, res) => {
      res.writeHead(500);
      res.end();
    });
    const { delivery } = await insertClaimedDelivery(url, {
      attemptCount: DEFAULT_RETRY_POLICY.maxAttempts - 1,
    });
    const { executor } = makeExecutor(dbHandle.db, redis);

    await executor(delivery, { renew: () => Promise.resolve(true) });
    const events = await waitForDeliveryEventCount(delivery.id, 2);

    const dead = events.find((e) => e.event.type === 'delivery.dead');
    expect(dead?.event.data.status).toBe('dead');
  });

  it('a 5xx publishes delivery.pending (retry) with the incremented attempt count', async () => {
    const url = await listen((req, res) => {
      res.writeHead(500);
      res.end();
    });
    const { delivery } = await insertClaimedDelivery(url);
    const { executor } = makeExecutor(dbHandle.db, redis);

    await executor(delivery, { renew: () => Promise.resolve(true) });
    const events = await waitForDeliveryEventCount(delivery.id, 2);

    const pending = events.find((e) => e.event.type === 'delivery.pending');
    expect(pending?.event.data.attemptCount).toBe(1);
  });

  it('admission rejection (destination disabled/circuit open) still publishes delivery.pending', async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    const { delivery, destination } = await insertClaimedDelivery(url);
    // Force the circuit open in Redis so admission rejects before any HTTP call.
    const { recordDestinationCircuitOutcome } = await import('@relay/redis');
    await recordDestinationCircuitOutcome(redis, {
      destinationId: destination.id,
      now: new Date(),
      success: false,
      failureThreshold: 1,
      probeToken: null,
      stateTtlSeconds: 3600,
    });
    const { executor } = makeExecutor(dbHandle.db, redis);

    await executor(delivery, { renew: () => Promise.resolve(true) });
    const events = await waitForDeliveryEventCount(delivery.id, 2); // in_flight, then pending (rejection)

    const types = events.map((e) => e.event.type);
    expect(types).toContain('delivery.in_flight');
    expect(types).toContain('delivery.pending');
    // No attempt was ever recorded for an admission rejection.
    expect(await fetchAttempts(delivery.id)).toHaveLength(0);
  });

  it('17 & 18. an unreachable Redis never affects the delivery outcome, even though admission also fails closed against it', async () => {
    const url = await listen((req, res) => {
      res.writeHead(200);
      res.end();
    });
    const { delivery } = await insertClaimedDelivery(url);
    // This Redis client is unreachable for EVERYTHING this executor does
    // with it, not just the WebSocket publish — including destination
    // admission (circuit/rate-limit/concurrency), which already fails
    // closed and reschedules rather than executing unmetered (ADR-009,
    // proven independently by destination-isolation.integration.test.ts's
    // "Redis unavailability" test). This test's own claim is narrower:
    // whatever admission does, the delivery is never left corrupted, and
    // the WebSocket publish attempts made along the way (fire-and-forget)
    // never throw out of `execute()` or leave it unresolved.
    const unreachableRedis = createRedisClient({ url: 'redis://127.0.0.1:59998/0' });
    const { executor } = makeExecutor(dbHandle.db, unreachableRedis);

    await executor(delivery, { renew: () => Promise.resolve(true) });

    const row = await fetchDelivery(delivery.id);
    // Admission fails closed (Redis unreachable) and reschedules — the
    // delivery is durably `pending`, never left `in_flight` or corrupted,
    // and never wrongly marked `succeeded` despite the destination
    // actually being reachable and returning 200.
    expect(row.status).toBe('pending');
    expect(row.leaseOwner).toBeNull();
    expect(await fetchAttempts(delivery.id)).toHaveLength(0);

    disconnectRedis(unreachableRedis);
  }, 20_000);

  it('a hanging publish never blocks execute() from returning (fire-and-forget, not awaited)', async () => {
    const url = await listen((req, res) => {
      res.writeHead(200);
      res.end();
    });
    const { delivery } = await insertClaimedDelivery(url);

    // A `publish` that never resolves — proves `execute()` does not
    // `await` this call, isolated from admission-check latency (which is
    // exercised separately by the test above and by
    // destination-isolation.integration.test.ts's "Redis unavailability"
    // test). Every other Redis operation still goes to the real client.
    const hangingRedis = new Proxy(redis, {
      get(target: Redis, prop: string | symbol, receiver: unknown): unknown {
        if (prop === 'publish') {
          return () => new Promise(() => {}); // never settles
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const { executor } = makeExecutor(dbHandle.db, hangingRedis);

    const startedAt = Date.now();
    await executor(delivery, { renew: () => Promise.resolve(true) });
    const elapsedMs = Date.now() - startedAt;

    const row = await fetchDelivery(delivery.id);
    expect(row.status).toBe('succeeded');
    expect(elapsedMs).toBeLessThan(2000);
  });
});
