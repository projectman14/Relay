import { schema, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import {
  createRedisClient,
  disconnectRedis,
  getScheduledCount,
  SCHEDULED_DELIVERIES_KEY,
  type Redis,
} from '@relay/redis';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { reconcileOnce } from './reconcile.js';

const { deliveries, destinations, events, projects, sources } = schema;

/**
 * Real-PostgreSQL, real-Redis tests for reconciliation
 * (docs/07-TESTING.md "Redis integration tests" +
 * docs/04-DELIVERY-ENGINE.md "Reconciliation"). Connects to Redis logical
 * DB 1 (vs. the default 0 that `packages/redis`'s own tests use) via a
 * `/1` path on the connection URL, so this file can run concurrently with
 * other Redis integration test files against the same Redis server
 * without key collisions on `relay:scheduled`.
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

beforeAll(async () => {
  ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('reconciliation'));
  await migrate(dbHandle.db, { migrationsFolder: '../../packages/db/migrations' });

  redis = createRedisClient({ url: withLogicalDb(REDIS_URL, 1) });
}, 30_000);

afterAll(async () => {
  disconnectRedis(redis);
  await teardownDb();
});

afterEach(async () => {
  await redis.del(SCHEDULED_DELIVERIES_KEY);
  await dbHandle.pool.query(
    'TRUNCATE TABLE attempts, deliveries, events, destinations, sources, projects CASCADE;',
  );
});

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
async function insertDestination(projectId: string) {
  const [row] = await dbHandle.db
    .insert(destinations)
    .values({ projectId, name: 'd', url: 'https://example.com', signingSecretCiphertext: 'c' })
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

async function makePendingDelivery(nextAttemptAt: Date) {
  const project = await insertProject();
  const source = await insertSource(project.id);
  const destination = await insertDestination(project.id);
  const event = await insertEvent(project.id, source.id);
  return insertDelivery(event.id, destination.id, { nextAttemptAt });
}

const defaultOptions = { horizonMs: 300_000, batchSize: 500, maxBatchesPerRun: 20 };

describe('reconcileOnce — sync pass', () => {
  it('schedules a due pending delivery into Redis', async () => {
    const now = new Date();
    const delivery = await makePendingDelivery(new Date(now.getTime() - 1000));

    const result = await reconcileOnce({ db: dbHandle.db, redis }, { now, ...defaultOptions });

    expect(result.syncedCount).toBe(1);
    const score = await redis.zscore(SCHEDULED_DELIVERIES_KEY, delivery.id);
    expect(score).not.toBeNull();
  });

  it('does not schedule a delivery due beyond the horizon', async () => {
    const now = new Date();
    await makePendingDelivery(new Date(now.getTime() + 10 * 60_000)); // 10 min out

    const result = await reconcileOnce(
      { db: dbHandle.db, redis },
      { now, ...defaultOptions, horizonMs: 60_000 }, // 1 min horizon
    );

    expect(result.syncedCount).toBe(0);
    expect(await getScheduledCount(redis)).toBe(0);
  });
});

describe('THE IMPORTANT PROPERTY TEST — Redis data loss never loses a delivery', () => {
  it('restores scheduling for existing PostgreSQL deliveries after Redis is completely emptied', async () => {
    const now = new Date();
    const deliveryA = await makePendingDelivery(new Date(now.getTime() - 5000));
    const deliveryB = await makePendingDelivery(new Date(now.getTime() - 1000));

    // Simulate total Redis data loss (equivalent to a Redis restart
    // without persistence).
    await redis.del(SCHEDULED_DELIVERIES_KEY);
    expect(await getScheduledCount(redis)).toBe(0);

    const result = await reconcileOnce({ db: dbHandle.db, redis }, { now, ...defaultOptions });

    expect(result.syncedCount).toBe(2);
    expect(await redis.zscore(SCHEDULED_DELIVERIES_KEY, deliveryA.id)).not.toBeNull();
    expect(await redis.zscore(SCHEDULED_DELIVERIES_KEY, deliveryB.id)).not.toBeNull();

    // And PostgreSQL — the source of truth — was never touched by this.
    const [row] = await dbHandle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, deliveryA.id));
    expect(row!.status).toBe('pending');
  });
});

describe('reconcileOnce — stale entry cleanup', () => {
  it('removes a Redis entry whose PostgreSQL delivery is no longer pending, without mutating PostgreSQL', async () => {
    const now = new Date();
    const delivery = await makePendingDelivery(new Date(now.getTime() - 1000));

    // Redis still thinks it's ready...
    await redis.zadd(SCHEDULED_DELIVERIES_KEY, now.getTime() - 1000, delivery.id);

    // ...but PostgreSQL has since moved on.
    await dbHandle.db
      .update(deliveries)
      .set({ status: 'succeeded', nextAttemptAt: null, completedAt: now })
      .where(eq(deliveries.id, delivery.id));

    const result = await reconcileOnce({ db: dbHandle.db, redis }, { now, ...defaultOptions });

    expect(result.staleRemovedCount).toBe(1);
    expect(await redis.zscore(SCHEDULED_DELIVERIES_KEY, delivery.id)).toBeNull();

    // PostgreSQL is authoritative and untouched — reconciliation never
    // writes to it.
    const [row] = await dbHandle.db.select().from(deliveries).where(eq(deliveries.id, delivery.id));
    expect(row!.status).toBe('succeeded');
  });

  it('leaves a genuinely-ready entry alone', async () => {
    const now = new Date();
    const delivery = await makePendingDelivery(new Date(now.getTime() - 1000));
    await redis.zadd(SCHEDULED_DELIVERIES_KEY, now.getTime() - 1000, delivery.id);

    const result = await reconcileOnce({ db: dbHandle.db, redis }, { now, ...defaultOptions });

    expect(result.staleRemovedCount).toBe(0);
    expect(await redis.zscore(SCHEDULED_DELIVERIES_KEY, delivery.id)).not.toBeNull();
  });
});

describe('reconcileOnce — idempotency / duplicate runs', () => {
  it('running reconciliation twice does not create duplicate or inconsistent state', async () => {
    const now = new Date();
    await makePendingDelivery(new Date(now.getTime() - 1000));
    await makePendingDelivery(new Date(now.getTime() - 2000));

    const first = await reconcileOnce({ db: dbHandle.db, redis }, { now, ...defaultOptions });
    const countAfterFirst = await getScheduledCount(redis);

    const second = await reconcileOnce({ db: dbHandle.db, redis }, { now, ...defaultOptions });
    const countAfterSecond = await getScheduledCount(redis);

    expect(first.syncedCount).toBe(2);
    expect(second.syncedCount).toBe(2); // re-synced, not skipped — but...
    expect(countAfterFirst).toBe(2);
    expect(countAfterSecond).toBe(2); // ...ZADD idempotency means no duplicates
  });
});

describe('reconcileOnce — pagination across multiple batches', () => {
  it('syncs all due deliveries even when there are more than one batch worth', async () => {
    const now = new Date();
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    const created = [];
    for (let i = 0; i < 7; i++) {
      created.push(
        await insertDelivery(event.id, destination.id, {
          nextAttemptAt: new Date(now.getTime() - (7 - i) * 1000),
        }),
      );
    }

    const result = await reconcileOnce(
      { db: dbHandle.db, redis },
      { now, horizonMs: 300_000, batchSize: 3, maxBatchesPerRun: 20 },
    );

    expect(result.syncedCount).toBe(7);
    expect(result.truncated).toBe(false);
    expect(await getScheduledCount(redis)).toBe(7);
  });
});
