/**
 * Real-PostgreSQL, real-Fastify-app integration tests for
 * `GET /api/v1/dlq` (docs/04-DELIVERY-ENGINE.md "Dead letter queue",
 * docs/05-API.md).
 */

import { schema, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import { createRedisClient, disconnectRedis, type Redis } from '@relay/redis';
import { randomBytes, randomUUID } from 'node:crypto';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { hashApiKey } from '../auth.js';
import type { Env } from '../env.js';

const { apiKeys, deliveries, destinations, events, projects, sources } = schema;

interface DlqEntry {
  deliveryId: string;
  [key: string]: unknown;
}
interface DlqListBody {
  entries: DlqEntry[];
  nextCursor: string | null;
}

const ENCRYPTION_KEY = 'test-encryption-key-for-dlq-tests';
const MIGRATIONS_FOLDER = '../../packages/db/migrations';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

function withLogicalDb(url: string, db: number): string {
  const parsed = new URL(url);
  parsed.pathname = `/${db}`;
  return parsed.toString();
}

function testEnv(): Env {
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
  };
}

let dbHandle: RelayDbHandle;
let teardownDb: () => Promise<void>;
let redis: Redis;
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('api-dlq'));
  await migrate(dbHandle.db, { migrationsFolder: MIGRATIONS_FOLDER });
  redis = createRedisClient({ url: withLogicalDb(REDIS_URL, 11) });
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
async function insertDestination(
  projectId: string,
  overrides: Partial<typeof destinations.$inferInsert> = {},
) {
  const [row] = await dbHandle.db
    .insert(destinations)
    .values({
      projectId,
      name: 'd',
      url: 'https://example.com',
      signingSecretCiphertext: 'c',
      ...overrides,
    })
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
      signatureValid: null,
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

describe('GET /api/v1/dlq', () => {
  it('lists only dead deliveries for the authenticated project', async () => {
    const project = await insertProject();
    const apiKey = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    await insertDelivery(event.id, destination.id, { status: 'pending' });
    await insertDelivery(event.id, destination.id, {
      status: 'succeeded',
      completedAt: new Date(),
    });
    const dead = await insertDelivery(event.id, destination.id, {
      status: 'dead',
      completedAt: new Date(),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/dlq',
      headers: { authorization: `Bearer ${apiKey}` },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<DlqListBody>();
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]!.deliveryId).toBe(dead.id);
  });

  it('returns 401 without an API key', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/dlq' });
    expect(res.statusCode).toBe(401);
  });

  it("never returns another project's dead deliveries", async () => {
    const projectA = await insertProject('a');
    const projectB = await insertProject('b');
    const keyB = await insertApiKey(projectB.id);
    const source = await insertSource(projectA.id);
    const destination = await insertDestination(projectA.id);
    const event = await insertEvent(projectA.id, source.id);
    await insertDelivery(event.id, destination.id, { status: 'dead', completedAt: new Date() });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/dlq',
      headers: { authorization: `Bearer ${keyB}` },
    });
    expect(res.json<DlqListBody>().entries).toHaveLength(0);
  });

  it('paginates via opaque cursor, with no overlap between pages', async () => {
    const project = await insertProject();
    const apiKey = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    for (let i = 0; i < 5; i++) {
      await insertDelivery(event.id, destination.id, { status: 'dead', completedAt: new Date() });
    }

    const res1 = await app.inject({
      method: 'GET',
      url: '/api/v1/dlq?limit=2',
      headers: { authorization: `Bearer ${apiKey}` },
    });
    const body1 = res1.json<DlqListBody>();
    expect(body1.entries).toHaveLength(2);
    expect(body1.nextCursor).not.toBeNull();
    expect(typeof body1.nextCursor).toBe('string');

    const res2 = await app.inject({
      method: 'GET',
      url: `/api/v1/dlq?limit=2&cursor=${encodeURIComponent(body1.nextCursor!)}`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    const body2 = res2.json<DlqListBody>();
    expect(body2.entries).toHaveLength(2);

    const ids1 = new Set(body1.entries.map((e) => e.deliveryId));
    const ids2 = new Set(body2.entries.map((e) => e.deliveryId));
    for (const id of ids2) expect(ids1.has(id)).toBe(false);
  });

  it('filters by destinationId', async () => {
    const project = await insertProject();
    const apiKey = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const destA = await insertDestination(project.id, { name: 'a' });
    const destB = await insertDestination(project.id, { name: 'b' });
    const event = await insertEvent(project.id, source.id);
    const deadA = await insertDelivery(event.id, destA.id, {
      status: 'dead',
      completedAt: new Date(),
    });
    await insertDelivery(event.id, destB.id, { status: 'dead', completedAt: new Date() });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/dlq?destinationId=${destA.id}`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    const body = res.json<DlqListBody>();
    expect(body.entries.map((e) => e.deliveryId)).toEqual([deadA.id]);
  });

  it('does not use an unbounded query — a large dead set still respects the requested limit', async () => {
    const project = await insertProject();
    const apiKey = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    for (let i = 0; i < 25; i++) {
      await insertDelivery(event.id, destination.id, { status: 'dead', completedAt: new Date() });
    }

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/dlq?limit=10',
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(res.json<DlqListBody>().entries).toHaveLength(10);
  });

  it('rejects a limit above the maximum page size', async () => {
    const project = await insertProject();
    const apiKey = await insertApiKey(project.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/dlq?limit=10000',
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(res.statusCode).toBe(400);
  });
});
