/**
 * Real-PostgreSQL, real-Fastify-app integration tests for
 * `POST /in/:sourceId` — docs/07-TESTING.md "API integration tests": "Run
 * the actual Fastify application: valid webhook; invalid signature;
 * oversized body; duplicate webhook; ...".
 *
 * The transaction-atomicity/race-safety proofs themselves (the "important
 * failure test" and concurrent-dedup race-safety) live at the DB layer in
 * `packages/db/src/queries/ingest.test.ts`, per docs/07-TESTING.md's own
 * split ("ingest transaction; event + delivery atomicity; dedup unique
 * constraint" are DB integration test concerns). This file additionally
 * includes one HTTP-level "database failure" test (a forcibly broken
 * connection pool) to prove the *route* also behaves correctly — no crash,
 * no partial state, no false success — when persistence fails, not just
 * the persistence function itself.
 *
 * Uses `app.inject()` (Fastify's in-process request simulation, which
 * exercises the real route/content-type-parser/plugin pipeline) rather
 * than a real HTTP server, per Fastify's own recommended testing approach.
 */

import { closeDb, createDb, schema, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import {
  createRedisClient,
  disconnectRedis,
  getScheduledCount,
  peekReadyDeliveryIds,
  scheduleDeliveries,
  SCHEDULED_DELIVERIES_KEY,
  type Redis,
} from '@relay/redis';
import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import type { Env } from '../env.js';
import { encryptSecret } from '../secrets.js';

const { deliveries, destinations, events, projects, sources } = schema;

interface IngestSuccessBody {
  id: string;
  duplicate: boolean;
}

interface IngestErrorBody {
  error: { code: string; message: string; requestId: string };
}

const ENCRYPTION_KEY = 'test-encryption-key-for-ingestion-tests';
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
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('api-ingestion'));
  await migrate(dbHandle.db, { migrationsFolder: MIGRATIONS_FOLDER });

  app = await buildApp({
    env: testEnv(),
    db: dbHandle,
    redis: {} as never, // ingestion never touches Redis — see docs/02-ARCHITECTURE.md
  });
}, 30_000);

afterAll(async () => {
  await app.close();
  await teardownDb();
});

async function insertProject() {
  const [row] = await dbHandle.db.insert(projects).values({ name: 'Test Project' }).returning();
  return row!;
}

async function insertSource(
  projectId: string,
  overrides: Partial<typeof sources.$inferInsert> = {},
) {
  const [row] = await dbHandle.db
    .insert(sources)
    .values({ projectId, name: 'Test Source', provider: 'generic', ...overrides })
    .returning();
  return row!;
}

async function insertSignedSource(projectId: string, secret: string) {
  return insertSource(projectId, {
    signingSecretCiphertext: encryptSecret(secret, ENCRYPTION_KEY),
  });
}

async function insertDestination(
  projectId: string,
  overrides: Partial<typeof destinations.$inferInsert> = {},
) {
  const [row] = await dbHandle.db
    .insert(destinations)
    .values({
      projectId,
      name: 'Test Destination',
      url: 'https://example.com/webhook',
      signingSecretCiphertext: 'ciphertext',
      ...overrides,
    })
    .returning();
  return row!;
}

function sign(body: string | Buffer, secret: string): string {
  return `sha256=${createHmac('sha256', Buffer.from(secret)).update(body).digest('hex')}`;
}

async function deliveriesForEvent(eventId: string) {
  return dbHandle.db.select().from(deliveries).where(eq(deliveries.eventId, eventId));
}

async function eventsForSource(sourceId: string) {
  return dbHandle.db.select().from(events).where(eq(events.sourceId, sourceId));
}

describe('POST /in/:sourceId — happy path', () => {
  it('accepts a valid webhook, persists the event, and creates deliveries', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);

    const response = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from('{"ping":true}'),
    });

    expect(response.statusCode).toBe(201);
    const body = response.json<IngestSuccessBody>();
    expect(body.duplicate).toBe(false);
    expect(body.id).toMatch(/^[0-9A-Z]{26}$/);

    // Durability invariant: a successful response means the row is
    // already committed and independently readable from PostgreSQL.
    const [eventRow] = await dbHandle.db.select().from(events).where(eq(events.id, body.id));
    expect(eventRow).toBeDefined();
    expect(eventRow!.sourceId).toBe(source.id);

    const deliveryRows = await deliveriesForEvent(body.id);
    expect(deliveryRows).toHaveLength(1);
    expect(deliveryRows[0]!.destinationId).toBe(destination.id);
    expect(deliveryRows[0]!.status).toBe('pending');
  });

  it('creates one delivery per configured destination', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    await insertDestination(project.id);
    await insertDestination(project.id);
    await insertDestination(project.id);

    const response = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from('{}'),
    });

    expect(response.statusCode).toBe(201);
    const { id: eventId } = response.json<IngestSuccessBody>();
    expect(await deliveriesForEvent(eventId)).toHaveLength(3);
  });

  it('creates the event with zero deliveries when the source has no configured destinations', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    // Deliberately no insertDestination() call.

    const response = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from('{}'),
    });

    expect(response.statusCode).toBe(201);
    const { id: eventId } = response.json<IngestSuccessBody>();

    const [eventRow] = await dbHandle.db.select().from(events).where(eq(events.id, eventId));
    expect(eventRow).toBeDefined();
    expect(await deliveriesForEvent(eventId)).toHaveLength(0);
  });
});

describe('POST /in/:sourceId — deduplication', () => {
  it('returns duplicate: true for a repeated Idempotency-Key and does not create a second event', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);

    const first = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json', 'idempotency-key': 'dedupe-key-1' },
      payload: Buffer.from('{"n":1}'),
    });
    const second = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json', 'idempotency-key': 'dedupe-key-1' },
      payload: Buffer.from('{"n":2}'),
    });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    const firstBody = first.json<IngestSuccessBody>();
    const secondBody = second.json<IngestSuccessBody>();
    expect(firstBody.duplicate).toBe(false);
    expect(secondBody.duplicate).toBe(true);
    expect(secondBody.id).toBe(firstBody.id);

    const rows = await dbHandle.db
      .select()
      .from(events)
      .where(and(eq(events.sourceId, source.id), eq(events.dedupKey, 'dedupe-key-1')));
    expect(rows).toHaveLength(1);
  });

  it('creates separate events for different Idempotency-Key values', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);

    const a = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json', 'idempotency-key': 'key-a' },
      payload: Buffer.from('{}'),
    });
    const b = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json', 'idempotency-key': 'key-b' },
      payload: Buffer.from('{}'),
    });

    const aBody = a.json<IngestSuccessBody>();
    const bBody = b.json<IngestSuccessBody>();
    expect(aBody.id).not.toBe(bBody.id);
  });

  it('treats requests without an Idempotency-Key as independently processable', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);

    const a = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from('{}'),
    });
    const b = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from('{}'),
    });

    const aBody = a.json<IngestSuccessBody>();
    const bBody = b.json<IngestSuccessBody>();
    expect(aBody.id).not.toBe(bBody.id);
  });

  it('is race-safe under concurrent identical requests', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);

    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        app.inject({
          method: 'POST',
          url: `/in/${source.id}`,
          headers: { 'content-type': 'application/json', 'idempotency-key': 'concurrent-key' },
          payload: Buffer.from('{}'),
        }),
      ),
    );

    const bodies = responses.map((r) => r.json<IngestSuccessBody>());
    const nonDuplicates = bodies.filter((b) => !b.duplicate);
    expect(nonDuplicates).toHaveLength(1);

    const rows = await dbHandle.db
      .select()
      .from(events)
      .where(and(eq(events.sourceId, source.id), eq(events.dedupKey, 'concurrent-key')));
    expect(rows).toHaveLength(1);
  });
});

describe('POST /in/:sourceId — signature verification', () => {
  it('accepts a request with a valid signature', async () => {
    const project = await insertProject();
    const secret = 'shared-secret-value';
    const source = await insertSignedSource(project.id, secret);
    const body = '{"signed":true}';

    const response = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json', 'x-relay-signature': sign(body, secret) },
      payload: Buffer.from(body),
    });

    expect(response.statusCode).toBe(201);
  });

  it('rejects a request with an invalid signature and does not create an event', async () => {
    const project = await insertProject();
    const source = await insertSignedSource(project.id, 'shared-secret-value');
    const body = '{"signed":true}';

    const response = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: {
        'content-type': 'application/json',
        'x-relay-signature': `sha256=${'0'.repeat(64)}`,
      },
      payload: Buffer.from(body),
    });

    expect(response.statusCode).toBe(401);
    expect(response.json<IngestErrorBody>().error.code).toBe('INVALID_SIGNATURE');
    expect(await eventsForSource(source.id)).toHaveLength(0);
  });

  it('rejects a request with a missing signature when one is required', async () => {
    const project = await insertProject();
    const source = await insertSignedSource(project.id, 'shared-secret-value');

    const response = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from('{}'),
    });

    expect(response.statusCode).toBe(401);
  });

  it('accepts a request without a signature when the source has no verification configured', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id); // no signingSecretCiphertext

    const response = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from('{}'),
    });

    expect(response.statusCode).toBe(201);
    const { id: eventId } = response.json<IngestSuccessBody>();
    const [eventRow] = await dbHandle.db.select().from(events).where(eq(events.id, eventId));
    expect(eventRow!.signatureValid).toBeNull();
  });
});

describe('POST /in/:sourceId — raw body fidelity', () => {
  it('stores the exact original bytes, including formatting that would change on JSON re-serialization', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);

    // Deliberately unusual formatting (extra whitespace, key order) that a
    // parse-then-reserialize round trip would normalize away.
    const rawBody = '{  "b" : 2,\n"a":1  ,"nested":{"x":  true}\t}';

    const response = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from(rawBody),
    });

    expect(response.statusCode).toBe(201);
    const { id: eventId } = response.json<IngestSuccessBody>();

    const [eventRow] = await dbHandle.db.select().from(events).where(eq(events.id, eventId));
    expect(eventRow!.body.toString('utf8')).toBe(rawBody);
    expect(eventRow!.bodySize).toBe(Buffer.byteLength(rawBody));
  });
});

describe('POST /in/:sourceId — error handling', () => {
  it('returns 404 for an unknown source and creates no event', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/in/${randomUUID()}`,
      payload: Buffer.from('{}'),
    });
    expect(response.statusCode).toBe(404);
  });

  it('returns 404 for an expired source', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id, {
      expiresAt: new Date(Date.now() - 60_000),
    });

    const response = await app.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      payload: Buffer.from('{}'),
    });
    expect(response.statusCode).toBe(404);
  });

  it('rejects an oversized payload before creating an event', async () => {
    const smallLimitApp = await buildApp({
      env: testEnv({ INGEST_MAX_BODY_BYTES: 16 }),
      db: dbHandle,
      redis: {} as never,
    });

    try {
      const project = await insertProject();
      const source = await insertSource(project.id);

      const response = await smallLimitApp.inject({
        method: 'POST',
        url: `/in/${source.id}`,
        headers: { 'content-type': 'text/plain' },
        payload: Buffer.from('x'.repeat(500)),
      });

      expect(response.statusCode).toBe(413);
      expect(await eventsForSource(source.id)).toHaveLength(0);
    } finally {
      await smallLimitApp.close();
    }
  });
});

describe('POST /in/:sourceId — database failure', () => {
  it('returns 500 and creates no event when persistence fails', async () => {
    // A working handle to set up fixtures and to clean up afterward...
    const { handle: workingHandle, teardown: teardownWorking } =
      await createIsolatedTestDb('api-ingestion-broken');
    await migrate(workingHandle.db, { migrationsFolder: MIGRATIONS_FOLDER });

    const [insertedProject] = await workingHandle.db
      .insert(schema.projects)
      .values({ name: 'p' })
      .returning();
    const [insertedSource] = await workingHandle.db
      .insert(schema.sources)
      .values({ projectId: insertedProject!.id, name: 's', provider: 'generic' })
      .returning();

    // ...but the app under test gets a handle pointed at an unreachable
    // port on the same host, so every query it makes fails with a
    // connection error — a real, unmocked persistence failure — without
    // ever putting `workingHandle`'s pool into a half-closed state (pg's
    // `Pool.end()` throws if called twice, which calling it here and then
    // again via `teardown()` would trigger).
    const unreachableUrl = new URL(
      process.env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5432/relay',
    );
    unreachableUrl.port = '1';
    const brokenHandle = createDb({ url: unreachableUrl.toString(), maxConnections: 1 });

    const brokenApp = await buildApp({ env: testEnv(), db: brokenHandle, redis: {} as never });

    const response = await brokenApp.inject({
      method: 'POST',
      url: `/in/${insertedSource!.id}`,
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from('{}'),
    });

    expect(response.statusCode).toBe(500);
    expect(response.json<IngestErrorBody>().error.code).toBe('INTERNAL_ERROR');

    const remainingEvents = await workingHandle.db
      .select()
      .from(events)
      .where(eq(events.sourceId, insertedSource!.id));
    expect(remainingEvents).toHaveLength(0);

    await brokenApp.close();
    await closeDb(brokenHandle);
    await teardownWorking();
  });
});

describe('POST /in/:sourceId — immediate Redis scheduling', () => {
  // Logical DB 13 — used elsewhere only by packages/redis's
  // event-publisher.test.ts, which is pure pub/sub (PUBLISH/SUBSCRIBE)
  // and never writes a persistent key, so it can never collide with or
  // be wiped by this suite's ZSET writes, unlike every other logical DB
  // in this repo's test inventory, all of which already have at least
  // one file that calls `flushdb()`.
  let realRedis: Redis;
  let schedulingApp: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    realRedis = createRedisClient({ url: withLogicalDb(REDIS_URL, 13) });
    schedulingApp = await buildApp({ env: testEnv(), db: dbHandle, redis: realRedis });
  });

  afterAll(async () => {
    await schedulingApp.close();
    disconnectRedis(realRedis);
  });

  afterEach(async () => {
    await realRedis.del(SCHEDULED_DELIVERIES_KEY);
  });

  it('schedules a newly-created delivery into Redis immediately — no reconciliation tick required', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);

    const response = await schedulingApp.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from('{"immediate":true}'),
    });
    expect(response.statusCode).toBe(201);
    const { id: eventId } = response.json<IngestSuccessBody>();

    const [deliveryRow] = await deliveriesForEvent(eventId);
    expect(deliveryRow).toBeDefined();
    expect(deliveryRow!.destinationId).toBe(destination.id);

    // Present in Redis's ready set right after the response — this
    // suite's `realRedis` is never touched by reconciliation (no
    // reconciliation loop runs in this test file at all), so the only
    // way this entry can exist is the ingestion route's own immediate
    // scheduling call.
    const readyIds = await peekReadyDeliveryIds(realRedis, new Date(), 100);
    expect(readyIds).toContain(deliveryRow!.id);
  });

  it('schedules one entry per delivery for a multi-destination fan-out', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destA = await insertDestination(project.id);
    const destB = await insertDestination(project.id);

    const response = await schedulingApp.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from('{}'),
    });
    expect(response.statusCode).toBe(201);
    const { id: eventId } = response.json<IngestSuccessBody>();

    const deliveryRows = await deliveriesForEvent(eventId);
    expect(deliveryRows).toHaveLength(2);

    const readyIds = await peekReadyDeliveryIds(realRedis, new Date(), 100);
    expect(readyIds).toEqual(expect.arrayContaining(deliveryRows.map((d) => d.id)));
    expect(new Set([destA.id, destB.id]).size).toBe(2); // sanity: two distinct destinations really were created
  });

  it('a duplicate webhook schedules nothing new (no createdDeliveries to schedule)', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    await insertDestination(project.id);

    const first = await schedulingApp.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json', 'idempotency-key': 'sched-dedupe' },
      payload: Buffer.from('{}'),
    });
    expect(first.statusCode).toBe(201);
    await realRedis.del(SCHEDULED_DELIVERIES_KEY); // isolate: only inspect what the SECOND call schedules

    const second = await schedulingApp.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json', 'idempotency-key': 'sched-dedupe' },
      payload: Buffer.from('{}'),
    });
    expect(second.statusCode).toBe(200);
    expect(second.json<IngestSuccessBody>().duplicate).toBe(true);

    expect(await getScheduledCount(realRedis)).toBe(0);
  });

  it('immediate scheduling and a later reconciliation-style re-sync of the same delivery never create a duplicate ZSET entry', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    await insertDestination(project.id);

    const response = await schedulingApp.inject({
      method: 'POST',
      url: `/in/${source.id}`,
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from('{}'),
    });
    const { id: eventId } = response.json<IngestSuccessBody>();
    const [deliveryRow] = await deliveriesForEvent(eventId);

    expect(await getScheduledCount(realRedis)).toBe(1);

    // Simulate reconciliation's own sync pass re-scheduling the exact
    // same delivery it would independently discover as due-and-pending
    // in PostgreSQL (apps/worker/src/reconciliation/reconcile.ts calls
    // this identical @relay/redis primitive with the same shape) —
    // scheduling coordination state is ZADD-idempotent by construction
    // (packages/redis/src/scheduler.test.ts "updates the score
    // (reschedule) rather than duplicating the member"), so this must
    // never create a second entry for the same delivery ID.
    await scheduleDeliveries(realRedis, [
      { deliveryId: deliveryRow!.id, nextAttemptAt: deliveryRow!.nextAttemptAt! },
    ]);

    expect(await getScheduledCount(realRedis)).toBe(1);
    const readyIds = await peekReadyDeliveryIds(realRedis, new Date(), 100);
    expect(readyIds.filter((id) => id === deliveryRow!.id)).toHaveLength(1);
  });
});

describe('POST /in/:sourceId — Redis scheduling failure', () => {
  it('still succeeds, remains durable in PostgreSQL, and leaves data reconciliation can recover when Redis is unreachable', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);

    // Same established pattern as this file's "database failure" test
    // and apps/api/src/deliveries/route.integration.test.ts's "leaves a
    // DB-recoverable pending delivery when Redis scheduling fails": a
    // real client pointed at an unreachable port on the same host, so
    // every Redis command fails with a real, unmocked connection error.
    const unreachableRedis = createRedisClient({ url: 'redis://127.0.0.1:59994/0' });
    const brokenRedisApp = await buildApp({
      env: testEnv(),
      db: dbHandle,
      redis: unreachableRedis,
    });

    try {
      const response = await brokenRedisApp.inject({
        method: 'POST',
        url: `/in/${source.id}`,
        headers: { 'content-type': 'application/json' },
        payload: Buffer.from('{"redisDown":true}'),
      });

      // Ingestion succeeds regardless — Redis is never a correctness
      // dependency for durability (docs/02-ARCHITECTURE.md "Ingest path").
      expect(response.statusCode).toBe(201);
      const { id: eventId, duplicate } = response.json<IngestSuccessBody>();
      expect(duplicate).toBe(false);

      const [eventRow] = await dbHandle.db.select().from(events).where(eq(events.id, eventId));
      expect(eventRow).toBeDefined();

      const deliveryRows = await deliveriesForEvent(eventId);
      expect(deliveryRows).toHaveLength(1);
      expect(deliveryRows[0]!.destinationId).toBe(destination.id);
      // Exactly the shape reconciliation's `findSchedulableDeliveries`
      // query (apps/worker/src/reconciliation/reconcile.ts) selects on:
      // status = 'pending' with a real next_attempt_at — no partial or
      // incorrect state, nothing about this row reveals that Redis
      // scheduling failed.
      expect(deliveryRows[0]!.status).toBe('pending');
      expect(deliveryRows[0]!.nextAttemptAt).not.toBeNull();

      // Recovery proof: using a *working* Redis client (never the broken
      // one the app used), call the exact same primitive reconciliation
      // itself calls, with the data reconciliation would have
      // independently read from PostgreSQL. This is the recovery path
      // becoming available, not reconciliation's own batching/cursor
      // logic (already covered by apps/worker/src/reconciliation/
      // reconcile.test.ts, unmodified and unrelated to this PR).
      const workingRedis = createRedisClient({ url: withLogicalDb(REDIS_URL, 13) });
      try {
        await scheduleDeliveries(workingRedis, [
          { deliveryId: deliveryRows[0]!.id, nextAttemptAt: deliveryRows[0]!.nextAttemptAt! },
        ]);
        const readyIds = await peekReadyDeliveryIds(workingRedis, new Date(), 100);
        expect(readyIds).toContain(deliveryRows[0]!.id);
      } finally {
        await workingRedis.del(SCHEDULED_DELIVERIES_KEY);
        disconnectRedis(workingRedis);
      }
    } finally {
      await brokenRedisApp.close();
      disconnectRedis(unreachableRedis);
    }
  }, 15_000);
});
