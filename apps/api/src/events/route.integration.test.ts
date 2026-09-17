/**
 * Real-PostgreSQL, real-Redis, real-Fastify-app integration tests for
 * event inspection (docs/05-API.md "Events"): list, get, payload, plus
 * authentication/authorization/security regression coverage.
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

const { apiKeys, deliveries, destinations, events, projects, sources } = schema;

interface ErrorBody {
  error: { code: string; message: string; requestId: string };
}

interface EventSummaryBody {
  id: string;
  sourceId: string;
  receivedAt: string;
  method: string;
  contentType: string | null;
  bodySize: number;
  signatureValid: boolean | null;
  dedupKey: string | null;
}

interface ListEventsBody {
  events: EventSummaryBody[];
  nextCursor: string | null;
}

interface EventDetailBody extends EventSummaryBody {
  headers: Record<string, unknown>;
  parsed: unknown;
  deliveries: Array<{
    deliveryId: string;
    destinationId: string;
    destinationName: string;
    status: string;
    attemptCount: number;
  }>;
}

const ENCRYPTION_KEY = 'test-encryption-key-for-events-tests';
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
  ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('api-events'));
  await migrate(dbHandle.db, { migrationsFolder: MIGRATIONS_FOLDER });
  // DB 7 — not used by any other apps/api test file (0, 3, 8, 10, 11, 12,
  // 15 are already claimed there; see the sources/destinations PR's own
  // notes on this). Only apps/worker uses 7, which never touches the
  // auth-rate-limit key namespace this file's many requests exercise, so
  // a shared number carries no equivalent collision risk.
  redis = createRedisClient({ url: withLogicalDb(REDIS_URL, 7) });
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
      url: 'https://example.com',
      signingSecretCiphertext: 'secret-cipher',
      ...overrides,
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
      headers: { 'x-test': 'abc', authorization: 'Bearer super-secret', cookie: 'sid=xyz' },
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

describe('GET /api/v1/events', () => {
  it('lists only the authenticated project’s events, newest first, summary shape only', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const otherSource = await insertSource(other.id);
    const mine = await insertEvent(project.id, source.id);
    await insertEvent(other.id, otherSource.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events',
      headers: { authorization: `Bearer ${rawKey}` },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<ListEventsBody>();
    expect(body.events.map((e) => e.id)).toEqual([mine.id]);
    // Summary shape only — no headers, no body, no deliveries.
    expect(body.events[0]).not.toHaveProperty('headers');
    expect(body.events[0]).not.toHaveProperty('body');
    expect(body.events[0]).not.toHaveProperty('deliveries');
  });

  it('paginates with a bounded, capped limit and a genuine (limit+1-derived) nextCursor', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    for (let i = 0; i < 5; i++) await insertEvent(project.id, source.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events?limit=2',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    const body = res.json<ListEventsBody>();
    expect(body.events).toHaveLength(2);
    expect(body.nextCursor).not.toBeNull();

    const res2 = await app.inject({
      method: 'GET',
      url: `/api/v1/events?limit=2&cursor=${encodeURIComponent(body.nextCursor!)}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    const body2 = res2.json<ListEventsBody>();
    expect(body2.events).toHaveLength(2);
    const ids1 = new Set(body.events.map((e) => e.id));
    for (const e of body2.events) expect(ids1.has(e.id)).toBe(false);
  });

  it('does not return a nextCursor once every event has been listed', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    await insertEvent(project.id, source.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events?limit=10',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.json<ListEventsBody>().nextCursor).toBeNull();
  });

  it('rejects a limit above the maximum', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events?limit=101',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(400);
  });

  it('filters by sourceId', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const sourceA = await insertSource(project.id);
    const sourceB = await insertSource(project.id);
    const matching = await insertEvent(project.id, sourceA.id);
    await insertEvent(project.id, sourceB.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/events?sourceId=${sourceA.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.json<ListEventsBody>().events.map((e) => e.id)).toEqual([matching.id]);
  });

  it('filters by dedupKey', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const matching = await insertEvent(project.id, source.id, { dedupKey: 'wanted-key' });
    await insertEvent(project.id, source.id, { dedupKey: 'other-key' });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events?dedupKey=wanted-key',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.json<ListEventsBody>().events.map((e) => e.id)).toEqual([matching.id]);
  });

  it('filters by receivedAfter/receivedBefore', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    await insertEvent(project.id, source.id, { receivedAt: new Date('2020-01-01T00:00:00Z') });
    const recent = await insertEvent(project.id, source.id, {
      receivedAt: new Date('2026-01-01T00:00:00Z'),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events?receivedAfter=2025-01-01T00:00:00.000Z',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.json<ListEventsBody>().events.map((e) => e.id)).toEqual([recent.id]);
  });

  it('rejects a malformed receivedAfter timestamp', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events?receivedAfter=not-a-date',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects an invalid deliveryStatus value', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events?deliveryStatus=not-a-real-status',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(400);
  });

  describe('destinationId / deliveryStatus filter semantics', () => {
    // Event E: delivery A -> destination X -> succeeded
    //          delivery B -> destination Y -> failed
    async function setupFanOutEvent(projectId: string) {
      const source = await insertSource(projectId);
      const destX = await insertDestination(projectId, { name: 'X' });
      const destY = await insertDestination(projectId, { name: 'Y' });
      const event = await insertEvent(projectId, source.id);
      await insertDelivery(event.id, destX.id, { status: 'succeeded', completedAt: new Date() });
      await insertDelivery(event.id, destY.id, { status: 'failed' });
      return { event, destX, destY };
    }

    it('destinationId=X matches; destinationId=X+deliveryStatus=failed does not', async () => {
      const project = await insertProject();
      const { rawKey } = await insertApiKey(project.id);
      const { event, destX } = await setupFanOutEvent(project.id);

      const matchRes = await app.inject({
        method: 'GET',
        url: `/api/v1/events?destinationId=${destX.id}`,
        headers: { authorization: `Bearer ${rawKey}` },
      });
      expect(matchRes.json<ListEventsBody>().events.map((e) => e.id)).toContain(event.id);

      const noMatchRes = await app.inject({
        method: 'GET',
        url: `/api/v1/events?destinationId=${destX.id}&deliveryStatus=failed`,
        headers: { authorization: `Bearer ${rawKey}` },
      });
      expect(noMatchRes.json<ListEventsBody>().events).toHaveLength(0);
    });

    it('destinationId=Y+deliveryStatus=failed matches (same delivery satisfies both)', async () => {
      const project = await insertProject();
      const { rawKey } = await insertApiKey(project.id);
      const { event, destY } = await setupFanOutEvent(project.id);

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/events?destinationId=${destY.id}&deliveryStatus=failed`,
        headers: { authorization: `Bearer ${rawKey}` },
      });
      expect(res.json<ListEventsBody>().events.map((e) => e.id)).toContain(event.id);
    });
  });

  it('returns 401 without an API key', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/events' });
    expect(res.statusCode).toBe(401);
  });

  it('returns 401 with an invalid API key', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events',
      headers: { authorization: 'Bearer relay_totally_invalid' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 401 with a revoked API key', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id, { revokedAt: new Date() });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events',
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('project A cannot list project B’s events', async () => {
    const projectA = await insertProject('A');
    const projectB = await insertProject('B');
    const { rawKey: keyA } = await insertApiKey(projectA.id);
    const sourceB = await insertSource(projectB.id);
    await insertEvent(projectB.id, sourceB.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events',
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(res.json<ListEventsBody>().events).toHaveLength(0);
  });
});

describe('GET /api/v1/events/:id', () => {
  it('returns event metadata with a bounded delivery summary', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id, { name: 'orders-webhook' });
    const event = await insertEvent(project.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id, {
      status: 'failed',
      attemptCount: 2,
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${event.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<EventDetailBody>();
    expect(body.id).toBe(event.id);
    expect(body.deliveries).toEqual([
      {
        deliveryId: delivery.id,
        destinationId: destination.id,
        destinationName: 'orders-webhook',
        status: 'failed',
        attemptCount: 2,
      },
    ]);
    expect(body.parsed).toBeNull();
  });

  it('redacts sensitive headers using the existing redactSensitiveHeaders utility', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const event = await insertEvent(project.id, source.id, {
      headers: {
        'x-test': 'plain-value',
        authorization: 'Bearer super-secret',
        cookie: 'sid=xyz',
        'set-cookie': 'sid=xyz',
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${event.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });

    const body = res.json<EventDetailBody>();
    expect(body.headers['x-test']).toBe('plain-value');
    expect(body.headers.authorization).toBe('[REDACTED]');
    expect(body.headers.cookie).toBe('[REDACTED]');
    expect(body.headers['set-cookie']).toBe('[REDACTED]');
    expect(JSON.stringify(body)).not.toContain('super-secret');
    expect(JSON.stringify(body)).not.toContain('sid=xyz');
  });

  it('never includes the raw body in the detail response', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const event = await insertEvent(project.id, source.id, {
      body: Buffer.from('{"marker":"raw-body-should-not-appear"}'),
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${event.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.json<EventDetailBody>()).not.toHaveProperty('body');
    expect(res.payload).not.toContain('raw-body-should-not-appear');
  });

  it('never includes any signing secret in the detail response', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id, {
      signingSecretCiphertext: 'opaque-ciphertext-marker',
    });
    const event = await insertEvent(project.id, source.id);
    await insertDelivery(event.id, destination.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${event.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.payload).not.toContain('opaque-ciphertext-marker');
  });

  it('returns deliveries: [] for a zero-delivery event, not a 404', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const event = await insertEvent(project.id, source.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${event.id}`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<EventDetailBody>().deliveries).toEqual([]);
  });

  it('produces an identical 404 body for cross-project and nonexistent (no existence leak)', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const { rawKey } = await insertApiKey(project.id);
    const otherSource = await insertSource(other.id);
    const foreign = await insertEvent(other.id, otherSource.id);

    const [crossProject, nonexistent] = await Promise.all([
      app.inject({
        method: 'GET',
        url: `/api/v1/events/${foreign.id}`,
        headers: { authorization: `Bearer ${rawKey}` },
      }),
      app.inject({
        method: 'GET',
        url: `/api/v1/events/${fakeUlid()}`,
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
    const source = await insertSource(project.id);
    const event = await insertEvent(project.id, source.id);
    const res = await app.inject({ method: 'GET', url: `/api/v1/events/${event.id}` });
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /api/v1/events/:id/payload', () => {
  it('returns exact bytes and content type for a JSON payload', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const rawJson = '{"order_id":"o_1","nested":{"a":1,"b":[1,2,3]}}';
    const event = await insertEvent(project.id, source.id, {
      body: Buffer.from(rawJson, 'utf8'),
      bodySize: Buffer.byteLength(rawJson),
      contentType: 'application/json',
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${event.id}/payload`,
      headers: { authorization: `Bearer ${rawKey}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.payload).toBe(rawJson);
  });

  it('preserves exact bytes for a non-JSON/binary payload', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const binaryBytes = Buffer.from([0x00, 0xff, 0x10, 0xab, 0xcd, 0x7f, 0x80, 0x01]);
    const event = await insertEvent(project.id, source.id, {
      body: binaryBytes,
      bodySize: binaryBytes.length,
      contentType: 'application/octet-stream',
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${event.id}/payload`,
      headers: { authorization: `Bearer ${rawKey}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/octet-stream');
    expect(Buffer.compare(res.rawPayload, binaryBytes)).toBe(0);
  });

  it('retrieves the payload for a zero-delivery event', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const source = await insertSource(project.id);
    const rawBody = '{"no":"destinations configured at ingest time"}';
    const event = await insertEvent(project.id, source.id, {
      body: Buffer.from(rawBody),
      bodySize: Buffer.byteLength(rawBody),
    });

    const deliveryRows = await dbHandle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.eventId, event.id));
    expect(deliveryRows).toHaveLength(0);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${event.id}/payload`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.payload).toBe(rawBody);
  });

  it('returns 404 for a nonexistent event', async () => {
    const project = await insertProject();
    const { rawKey } = await insertApiKey(project.id);
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${fakeUlid()}/payload`,
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(res.statusCode).toBe(404);
  });

  it('project A cannot fetch project B’s event payload', async () => {
    const projectA = await insertProject('A');
    const projectB = await insertProject('B');
    const { rawKey: keyA } = await insertApiKey(projectA.id);
    const sourceB = await insertSource(projectB.id);
    const eventB = await insertEvent(projectB.id, sourceB.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${eventB.id}/payload`,
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns 401 without an API key', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const event = await insertEvent(project.id, source.id);
    const res = await app.inject({ method: 'GET', url: `/api/v1/events/${event.id}/payload` });
    expect(res.statusCode).toBe(401);
  });
});
