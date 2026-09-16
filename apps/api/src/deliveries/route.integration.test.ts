/**
 * Real-PostgreSQL, real-Redis, real-Fastify-app integration tests for
 * delivery inspection/attempts/payload/replay (docs/05-API.md
 * "Deliveries", "Replay"; docs/07-TESTING.md "API integration tests").
 * Uses `app.inject()` per the pattern established in
 * `ingestion/ingest.integration.test.ts`.
 */

import { schema, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import { createRedisClient, disconnectRedis, getScheduledCount, type Redis } from '@relay/redis';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { hashApiKey } from '../auth.js';
import type { Env } from '../env.js';

const { apiKeys, attempts, deliveries, destinations, events, projects, sources } = schema;

interface ErrorBody {
  error: { code: string; message: string; requestId: string };
}

interface DeliveryDetailBody {
  delivery: { id: string; [key: string]: unknown };
  event: { id: string; headers: Record<string, unknown>; [key: string]: unknown };
  destination: { id: string; signingSecretCiphertext?: string; [key: string]: unknown };
}

interface AttemptListBody {
  attempts: {
    attemptNumber: number;
    responseBodyTruncated: boolean;
    responseBody: string | null;
    responseHeaders: Record<string, unknown>;
  }[];
  nextCursor: string | null;
}

interface ReplayResponseBody {
  originalDeliveryId: string;
  replayDeliveryId: string;
  status: string;
  idempotent: boolean;
}

const ENCRYPTION_KEY = 'test-encryption-key-for-deliveries-tests';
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
  ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('api-deliveries'));
  await migrate(dbHandle.db, { migrationsFolder: MIGRATIONS_FOLDER });
  redis = createRedisClient({ url: withLogicalDb(REDIS_URL, 8) });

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
async function insertApiKey(projectId: string): Promise<string> {
  const rawKey = `relay_test_${randomUUID()}`;
  await dbHandle.db.insert(apiKeys).values({
    projectId,
    name: 'test key',
    keyHash: hashApiKey(rawKey),
    keyPrefix: rawKey.slice(0, 12),
  });
  return rawKey;
}
async function insertSource(projectId: string) {
  const [row] = await dbHandle.db
    .insert(sources)
    .values({ projectId, name: 's', provider: 'generic' })
    .returning();
  return row!;
}
async function insertDestination(projectId: string) {
  const [row] = await dbHandle.db
    .insert(destinations)
    .values({
      projectId,
      name: 'd',
      url: 'https://example.com',
      signingSecretCiphertext: 'secret-cipher',
    })
    .returning();
  return row!;
}
async function insertEvent(
  projectId: string,
  sourceId: string,
  overrides: Partial<typeof events.$inferInsert> = {},
) {
  const [row] = await dbHandle.db
    .insert(events)
    .values({
      id: fakeUlid(),
      projectId,
      sourceId,
      method: 'POST',
      headers: { 'x-test': 'abc', authorization: 'Bearer super-secret' },
      body: Buffer.from('{"hello":"world"}'),
      bodySize: 18,
      contentType: 'application/json',
      signatureValid: true,
      ...overrides,
    })
    .returning();
  return row!;
}
async function insertDelivery(
  eventId: string,
  destinationId: string,
  overrides: Partial<typeof deliveries.$inferInsert> = {},
) {
  const [row] = await dbHandle.db
    .insert(deliveries)
    .values({ eventId, destinationId, status: 'pending', nextAttemptAt: new Date(), ...overrides })
    .returning();
  return row!;
}
async function insertAttempt(
  deliveryId: string,
  attemptNumber: number,
  overrides: Partial<typeof attempts.$inferInsert> = {},
) {
  const [row] = await dbHandle.db
    .insert(attempts)
    .values({ deliveryId, attemptNumber, statusCode: 200, ...overrides })
    .returning();
  return row!;
}

async function setup() {
  const project = await insertProject();
  const apiKey = await insertApiKey(project.id);
  const source = await insertSource(project.id);
  const destination = await insertDestination(project.id);
  const event = await insertEvent(project.id, source.id);
  return { project, apiKey, source, destination, event };
}

interface DeliveryListBody {
  deliveries: {
    deliveryId: string;
    status: string;
    sourceId: string;
    destinationId: string;
    [key: string]: unknown;
  }[];
  nextCursor: string | null;
}

describe('GET /api/v1/deliveries', () => {
  it('lists deliveries across every status, newest first', async () => {
    const { apiKey, event, destination } = await setup();
    const pending = await insertDelivery(event.id, destination.id, { status: 'pending' });
    const succeeded = await insertDelivery(event.id, destination.id, {
      status: 'succeeded',
      completedAt: new Date(),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/deliveries',
      headers: { authorization: `Bearer ${apiKey}` },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<DeliveryListBody>();
    expect(body.deliveries.map((d) => d.deliveryId)).toEqual([succeeded.id, pending.id]);
  });

  it('returns 401 without an API key', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/deliveries' });
    expect(res.statusCode).toBe(401);
  });

  it("never returns another project's deliveries", async () => {
    const { event, destination } = await setup();
    await insertDelivery(event.id, destination.id, { status: 'pending' });

    const otherProject = await insertProject('other');
    const otherKey = await insertApiKey(otherProject.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/deliveries',
      headers: { authorization: `Bearer ${otherKey}` },
    });
    expect(res.json<DeliveryListBody>().deliveries).toHaveLength(0);
  });

  it('filters by status', async () => {
    const { apiKey, event, destination } = await setup();
    await insertDelivery(event.id, destination.id, { status: 'pending' });
    const failed = await insertDelivery(event.id, destination.id, {
      status: 'failed',
      completedAt: new Date(),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/deliveries?status=failed',
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(res.json<DeliveryListBody>().deliveries.map((d) => d.deliveryId)).toEqual([failed.id]);
  });

  it('rejects an invalid status value', async () => {
    const { apiKey } = await setup();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/deliveries?status=not-a-real-status',
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(res.statusCode).toBe(400);
  });

  it('paginates via opaque cursor, with no overlap between pages', async () => {
    const { apiKey, event, destination } = await setup();
    for (let i = 0; i < 5; i++) {
      await insertDelivery(event.id, destination.id, { status: 'pending' });
    }

    const res1 = await app.inject({
      method: 'GET',
      url: '/api/v1/deliveries?limit=2',
      headers: { authorization: `Bearer ${apiKey}` },
    });
    const body1 = res1.json<DeliveryListBody>();
    expect(body1.deliveries).toHaveLength(2);
    expect(body1.nextCursor).not.toBeNull();

    const res2 = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries?limit=2&cursor=${encodeURIComponent(body1.nextCursor!)}`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    const body2 = res2.json<DeliveryListBody>();
    expect(body2.deliveries).toHaveLength(2);

    const ids1 = new Set(body1.deliveries.map((d) => d.deliveryId));
    const ids2 = new Set(body2.deliveries.map((d) => d.deliveryId));
    for (const id of ids2) expect(ids1.has(id)).toBe(false);
  });

  it('rejects a limit above the maximum page size', async () => {
    const { apiKey } = await setup();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/deliveries?limit=10000',
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /api/v1/deliveries/:id', () => {
  it('fetches an existing delivery', async () => {
    const { apiKey, event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${delivery.id}`,
      headers: { authorization: `Bearer ${apiKey}` },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<DeliveryDetailBody>();
    expect(body.delivery.id).toBe(delivery.id);
    expect(body.event.id).toBe(event.id);
    expect(body.destination.id).toBe(destination.id);
    expect(body.destination.signingSecretCiphertext).toBeUndefined(); // never exposed
  });

  it('returns 401 without an API key', async () => {
    const { event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id);

    const res = await app.inject({ method: 'GET', url: `/api/v1/deliveries/${delivery.id}` });
    expect(res.statusCode).toBe(401);
  });

  it('returns 401 with an invalid API key', async () => {
    const { event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${delivery.id}`,
      headers: { authorization: 'Bearer not-a-real-key' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 404 for a missing delivery', async () => {
    const { apiKey } = await setup();
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${randomUUID()}`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 for a delivery belonging to another project', async () => {
    const { event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id);
    const otherProject = await insertProject('other');
    const otherKey = await insertApiKey(otherProject.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${delivery.id}`,
      headers: { authorization: `Bearer ${otherKey}` },
    });
    expect(res.statusCode).toBe(404);
  });

  it('redacts sensitive inbound headers', async () => {
    const { apiKey, source, project } = await setup();
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${delivery.id}`,
      headers: { authorization: `Bearer ${apiKey}` },
    });

    const body = res.json<DeliveryDetailBody>();
    expect(body.event.headers.authorization).toBe('[REDACTED]');
    expect(body.event.headers['x-test']).toBe('abc');
  });
});

describe('GET /api/v1/deliveries/:id/attempts', () => {
  it('paginates attempt history newest-first', async () => {
    const { apiKey, event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id);
    for (let i = 1; i <= 5; i++) await insertAttempt(delivery.id, i);

    const res1 = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${delivery.id}/attempts?limit=2`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(res1.statusCode).toBe(200);
    const body1 = res1.json<AttemptListBody>();
    expect(body1.attempts.map((a) => a.attemptNumber)).toEqual([5, 4]);
    expect(body1.nextCursor).not.toBeNull();

    const res2 = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${delivery.id}/attempts?limit=2&cursor=${encodeURIComponent(body1.nextCursor!)}`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    const body2 = res2.json<AttemptListBody>();
    expect(body2.attempts.map((a) => a.attemptNumber)).toEqual([3, 2]);
  });

  it('respects existing response-body truncation semantics and redacts sensitive response headers', async () => {
    const { apiKey, event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id);
    await insertAttempt(delivery.id, 1, {
      responseBody: Buffer.from('partial-body'),
      responseBodyTruncated: true,
      responseHeaders: { 'content-type': 'text/plain', 'set-cookie': 'session=abc' },
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${delivery.id}/attempts`,
      headers: { authorization: `Bearer ${apiKey}` },
    });

    const body = res.json<AttemptListBody>();
    expect(body.attempts[0]!.responseBodyTruncated).toBe(true);
    expect(Buffer.from(body.attempts[0]!.responseBody!, 'base64').toString()).toBe('partial-body');
    expect(body.attempts[0]!.responseHeaders['set-cookie']).toBe('[REDACTED]');
  });

  it('returns 404 for a delivery from another project', async () => {
    const { event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id);
    const otherProject = await insertProject('other');
    const otherKey = await insertApiKey(otherProject.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${delivery.id}/attempts`,
      headers: { authorization: `Bearer ${otherKey}` },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('GET /api/v1/deliveries/:id/payload', () => {
  it('returns the exact raw bytes with the original content type', async () => {
    const { apiKey, event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${delivery.id}/payload`,
      headers: { authorization: `Bearer ${apiKey}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/json');
    expect(res.rawPayload.toString()).toBe('{"hello":"world"}');
  });

  it("cannot be used to retrieve another project's payload", async () => {
    const { event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id);
    const otherProject = await insertProject('other');
    const otherKey = await insertApiKey(otherProject.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/deliveries/${delivery.id}/payload`,
      headers: { authorization: `Bearer ${otherKey}` },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /api/v1/deliveries/:id/replay', () => {
  it('replays a dead delivery, creating a new delivery scheduled through Redis', async () => {
    const { apiKey, event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id, {
      status: 'dead',
      attemptCount: 8,
      completedAt: new Date(),
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${delivery.id}/replay`,
      headers: { authorization: `Bearer ${apiKey}`, 'idempotency-key': randomUUID() },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json<ReplayResponseBody>();
    expect(body.originalDeliveryId).toBe(delivery.id);
    expect(body.replayDeliveryId).not.toBe(delivery.id);
    expect(body.status).toBe('pending');
    expect(body.idempotent).toBe(false);

    const [newDelivery] = await dbHandle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, body.replayDeliveryId));
    expect(newDelivery!.attemptCount).toBe(0);
    expect(newDelivery!.replayedFrom).toBe(delivery.id);

    // Scheduled through the normal Redis scheduler, not a special replay path.
    expect(await getScheduledCount(redis)).toBe(1);
  });

  it('requires an Idempotency-Key header', async () => {
    const { apiKey, event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id, { status: 'dead' });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${delivery.id}/replay`,
      headers: { authorization: `Bearer ${apiKey}` },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json<ErrorBody>();
    expect(body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('the same idempotency key replayed twice returns the same replay, second call 200 not 201', async () => {
    const { apiKey, event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id, { status: 'dead' });
    const key = randomUUID();

    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${delivery.id}/replay`,
      headers: { authorization: `Bearer ${apiKey}`, 'idempotency-key': key },
    });
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${delivery.id}/replay`,
      headers: { authorization: `Bearer ${apiKey}`, 'idempotency-key': key },
    });

    expect(res1.statusCode).toBe(201);
    expect(res2.statusCode).toBe(200);
    expect(res1.json<ReplayResponseBody>().replayDeliveryId).toBe(
      res2.json<ReplayResponseBody>().replayDeliveryId,
    );
  });

  it.each(['pending', 'in_flight', 'succeeded'] as const)(
    'returns 409 for a non-eligible (%s) delivery',
    async (status) => {
      const { apiKey, event, destination } = await setup();
      const overrides: Partial<typeof deliveries.$inferInsert> =
        status === 'in_flight'
          ? { status, leaseOwner: 'w', leaseExpiresAt: new Date(Date.now() + 30_000) }
          : status === 'succeeded'
            ? { status, completedAt: new Date() }
            : { status, nextAttemptAt: new Date() };
      const delivery = await insertDelivery(event.id, destination.id, overrides);

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/deliveries/${delivery.id}/replay`,
        headers: { authorization: `Bearer ${apiKey}`, 'idempotency-key': randomUUID() },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json<ErrorBody>().error.code).toBe('REPLAY_NOT_ELIGIBLE');
    },
  );

  it('returns 404 replaying a delivery from another project', async () => {
    const { event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id, { status: 'dead' });
    const otherProject = await insertProject('other');
    const otherKey = await insertApiKey(otherProject.id);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${delivery.id}/replay`,
      headers: { authorization: `Bearer ${otherKey}`, 'idempotency-key': randomUUID() },
    });
    expect(res.statusCode).toBe(404);
  });

  it('leaves a DB-recoverable pending delivery when Redis scheduling fails', async () => {
    const { apiKey, event, destination } = await setup();
    const delivery = await insertDelivery(event.id, destination.id, { status: 'dead' });

    const brokenRedisApp = await buildApp({
      env: testEnv(),
      db: dbHandle,
      redis: createRedisClient({ url: 'redis://127.0.0.1:59996/0' }),
    });

    const res = await brokenRedisApp.inject({
      method: 'POST',
      url: `/api/v1/deliveries/${delivery.id}/replay`,
      headers: { authorization: `Bearer ${apiKey}`, 'idempotency-key': randomUUID() },
    });

    // The replay itself still succeeds — Redis is never a correctness dependency.
    expect(res.statusCode).toBe(201);
    const body = res.json<ReplayResponseBody>();

    const [newDelivery] = await dbHandle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, body.replayDeliveryId));
    expect(newDelivery!.status).toBe('pending');
    expect(newDelivery!.nextAttemptAt).not.toBeNull();

    await brokenRedisApp.close();
  }, 15_000);
});
