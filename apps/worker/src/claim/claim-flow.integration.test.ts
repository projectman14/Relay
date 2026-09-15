import { claimPendingDelivery, schema, type RelayDbHandle } from '@relay/db';
import { createIsolatedTestDb } from '@relay/db/test-support';
import {
  claimReadyDeliveries,
  createRedisClient,
  disconnectRedis,
  SCHEDULED_DELIVERIES_KEY,
  scheduleDelivery,
  type Redis,
} from '@relay/redis';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const { deliveries, destinations, events, projects, sources } = schema;

/**
 * Real-PostgreSQL, real-Redis tests proving the two-hop flow
 * (docs/04-DELIVERY-ENGINE.md "Authoritative claim") actually works
 * end-to-end using the real `@relay/redis` and `@relay/db` functions
 * together — not just each one individually (those are covered
 * exhaustively in `packages/redis/src/scheduler.test.ts` and
 * `packages/db/src/queries/leases.test.ts`). Uses Redis logical DB 3
 * (distinct from other Redis-integration test files in this repo) so it
 * can run concurrently with them without key collisions.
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
  ({ handle: dbHandle, teardown: teardownDb } = await createIsolatedTestDb('claim-flow'));
  await migrate(dbHandle.db, { migrationsFolder: '../../packages/db/migrations' });
  redis = createRedisClient({ url: withLogicalDb(REDIS_URL, 3) });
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
async function insertDelivery(overrides: Partial<typeof deliveries.$inferInsert> = {}) {
  const project = await insertProject();
  const source = await insertSource(project.id);
  const destination = await insertDestination(project.id);
  const event = await insertEvent(project.id, source.id);
  const [row] = await dbHandle.db
    .insert(deliveries)
    .values({
      eventId: event.id,
      destinationId: destination.id,
      status: 'pending',
      nextAttemptAt: new Date(),
      ...overrides,
    })
    .returning();
  return row!;
}

const LEASE_MS = 30_000;

describe('claim flow: Redis candidate -> PostgreSQL authoritative claim', () => {
  it('a scheduled delivery is claimable end-to-end', async () => {
    const now = new Date();
    const delivery = await insertDelivery({ nextAttemptAt: new Date(now.getTime() - 1000) });
    await scheduleDelivery(redis, delivery.id, delivery.nextAttemptAt!);

    const candidates = await claimReadyDeliveries(redis, now, 10);
    expect(candidates).toEqual([delivery.id]);

    const claimed = await claimPendingDelivery(dbHandle.db, {
      deliveryId: candidates[0]!,
      workerId: 'worker-a',
      now,
      leaseDurationMs: LEASE_MS,
    });

    expect(claimed).not.toBeNull();
    expect(claimed!.status).toBe('in_flight');
  });

  it('a stale Redis candidate (PostgreSQL already terminal) is safely discarded, no claim occurs', async () => {
    const now = new Date();
    const delivery = await insertDelivery({
      status: 'succeeded',
      nextAttemptAt: null,
      completedAt: now,
    });
    // Redis still has it scheduled — e.g. it was added before the
    // delivery reached a terminal state, and reconciliation's stale
    // cleanup hasn't run yet.
    await redis.zadd(SCHEDULED_DELIVERIES_KEY, now.getTime() - 1000, delivery.id);

    const candidates = await claimReadyDeliveries(redis, now, 10);
    expect(candidates).toEqual([delivery.id]); // Redis returns it — it doesn't know better

    const claimed = await claimPendingDelivery(dbHandle.db, {
      deliveryId: candidates[0]!,
      workerId: 'worker-a',
      now,
      leaseDurationMs: LEASE_MS,
    });

    expect(claimed).toBeNull(); // PostgreSQL is authoritative and refuses it

    const [row] = await dbHandle.db.select().from(deliveries).where(eq(deliveries.id, delivery.id));
    expect(row!.status).toBe('succeeded'); // untouched
  });

  it.each(['dead', 'paused', 'in_flight'] as const)(
    'a stale Redis candidate for a %s PostgreSQL delivery is safely discarded',
    async (status) => {
      const now = new Date();
      const overrides: Partial<typeof deliveries.$inferInsert> =
        status === 'in_flight'
          ? {
              status,
              nextAttemptAt: null,
              leaseOwner: 'someone-else',
              leaseExpiresAt: new Date(now.getTime() + 60_000),
            }
          : { status, nextAttemptAt: new Date(now.getTime() - 1000) };
      const delivery = await insertDelivery(overrides);
      await redis.zadd(SCHEDULED_DELIVERIES_KEY, now.getTime() - 1000, delivery.id);

      const candidates = await claimReadyDeliveries(redis, now, 10);
      const claimed = await claimPendingDelivery(dbHandle.db, {
        deliveryId: candidates[0]!,
        workerId: 'worker-a',
        now,
        leaseDurationMs: LEASE_MS,
      });

      expect(claimed).toBeNull();
    },
  );

  it('50 deliveries, 5 concurrent workers: every delivery claimed by exactly one worker, none lost or duplicated', async () => {
    const now = new Date();
    const created = await Promise.all(
      Array.from({ length: 50 }, () =>
        insertDelivery({ nextAttemptAt: new Date(now.getTime() - 1000) }),
      ),
    );
    await Promise.all(created.map((d) => scheduleDelivery(redis, d.id, d.nextAttemptAt!)));

    async function runWorker(workerId: string): Promise<string[]> {
      const claimedIds: string[] = [];
      const candidates = await claimReadyDeliveries(redis, now, 50);
      const results = await Promise.all(
        candidates.map((deliveryId) =>
          claimPendingDelivery(dbHandle.db, {
            deliveryId,
            workerId,
            now,
            leaseDurationMs: LEASE_MS,
          }),
        ),
      );
      for (const result of results) {
        if (result) claimedIds.push(result.id);
      }
      return claimedIds;
    }

    // Redis's atomic claim script already guarantees no candidate is
    // handed to more than one caller, but running several "workers"
    // concurrently against the same 50-entry schedule still exercises
    // the full real coordination path together.
    const workerResults = await Promise.all(
      Array.from({ length: 5 }, (_, i) => runWorker(`worker-${i}`)),
    );

    const allClaimed = workerResults.flat();
    expect(allClaimed).toHaveLength(50);
    expect(new Set(allClaimed).size).toBe(50);
    expect(new Set(allClaimed)).toEqual(new Set(created.map((d) => d.id)));

    const statuses = await dbHandle.db.select().from(deliveries);
    expect(statuses.every((row) => row.status === 'in_flight')).toBe(true);
  });
});
