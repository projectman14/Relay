import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { RelayDbHandle } from '../client.js';
import { deliveries, destinations, events, projects, sources } from '../schema.js';
import { createIsolatedTestDb } from '../test-support.js';
import {
  claimPendingDelivery,
  recoverExpiredLeases,
  releaseDeliveryLease,
  renewDeliveryLease,
} from './leases.js';

/**
 * Real-PostgreSQL tests for the worker lease lifecycle
 * (docs/04-DELIVERY-ENGINE.md "Authoritative claim", "Lease lifecycle").
 * This is where the architecture's central synchronization point —
 * PostgreSQL's conditional UPDATE — is proven directly, including under
 * real concurrency.
 */
let handle: RelayDbHandle;
let teardown: () => Promise<void>;

beforeAll(async () => {
  ({ handle, teardown } = await createIsolatedTestDb('leases'));
  await migrate(handle.db, { migrationsFolder: './migrations' });
}, 30_000);

afterAll(async () => {
  await teardown();
});

beforeEach(async () => {
  await handle.pool.query(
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
  const [row] = await handle.db.insert(projects).values({ name: 'p' }).returning();
  return row!;
}
async function insertSource(projectId: string) {
  const [row] = await handle.db
    .insert(sources)
    .values({ projectId, name: 's', provider: 'generic' })
    .returning();
  return row!;
}
async function insertDestination(projectId: string) {
  const [row] = await handle.db
    .insert(destinations)
    .values({ projectId, name: 'd', url: 'https://example.com', signingSecretCiphertext: 'c' })
    .returning();
  return row!;
}
async function insertEvent(projectId: string, sourceId: string) {
  const [row] = await handle.db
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
  const [row] = await handle.db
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

describe('claimPendingDelivery', () => {
  it('claims a due pending delivery: PENDING -> IN_FLIGHT + lease', async () => {
    const now = new Date();
    const delivery = await insertDelivery({ nextAttemptAt: new Date(now.getTime() - 1000) });

    const claimed = await claimPendingDelivery(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      now,
      leaseDurationMs: LEASE_MS,
    });

    expect(claimed).not.toBeNull();
    expect(claimed!.status).toBe('in_flight');
    expect(claimed!.leaseOwner).toBe('worker-a');
    expect(claimed!.leaseExpiresAt?.getTime()).toBe(now.getTime() + LEASE_MS);
  });

  it('does NOT increment attempt_count', async () => {
    const now = new Date();
    const delivery = await insertDelivery({
      nextAttemptAt: new Date(now.getTime() - 1000),
      attemptCount: 2,
    });

    const claimed = await claimPendingDelivery(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      now,
      leaseDurationMs: LEASE_MS,
    });

    expect(claimed!.attemptCount).toBe(2);
  });

  it('cannot claim a delivery that is not yet due', async () => {
    const now = new Date();
    const delivery = await insertDelivery({ nextAttemptAt: new Date(now.getTime() + 60_000) });

    const claimed = await claimPendingDelivery(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      now,
      leaseDurationMs: LEASE_MS,
    });

    expect(claimed).toBeNull();
  });

  it.each(['succeeded', 'failed', 'dead', 'paused', 'in_flight'] as const)(
    'cannot claim a %s delivery',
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
          : status === 'succeeded'
            ? { status, nextAttemptAt: null, completedAt: now }
            : {
                status,
                nextAttemptAt: status === 'paused' ? new Date(now.getTime() - 1000) : null,
              };
      const delivery = await insertDelivery(overrides);

      const claimed = await claimPendingDelivery(handle.db, {
        deliveryId: delivery.id,
        workerId: 'worker-a',
        now,
        leaseDurationMs: LEASE_MS,
      });

      expect(claimed).toBeNull();
    },
  );

  it('returns null for a nonexistent delivery', async () => {
    const claimed = await claimPendingDelivery(handle.db, {
      deliveryId: randomUUID(),
      workerId: 'worker-a',
      now: new Date(),
      leaseDurationMs: LEASE_MS,
    });
    expect(claimed).toBeNull();
  });

  it('is race-safe: exactly one of many concurrent claimants succeeds', async () => {
    const now = new Date();
    const delivery = await insertDelivery({ nextAttemptAt: new Date(now.getTime() - 1000) });

    const CONCURRENCY = 10;
    const results = await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, i) =>
        claimPendingDelivery(handle.db, {
          deliveryId: delivery.id,
          workerId: `worker-${i}`,
          now,
          leaseDurationMs: LEASE_MS,
        }),
      ),
    );

    const successes = results.filter((r) => r !== null);
    expect(successes).toHaveLength(1);
  });

  it('under concurrent load across many deliveries, each is claimed by exactly one of several workers', async () => {
    const now = new Date();
    const deliveryList = await Promise.all(
      Array.from({ length: 50 }, () =>
        insertDelivery({ nextAttemptAt: new Date(now.getTime() - 1000) }),
      ),
    );
    const workerIds = Array.from({ length: 5 }, (_, i) => `worker-${i}`);

    // Each of 5 "workers" races to claim all 50 deliveries concurrently —
    // simulates multiple worker processes pulling from the same
    // candidate set.
    const attempts = deliveryList.flatMap((delivery) =>
      workerIds.map((workerId) =>
        claimPendingDelivery(handle.db, {
          deliveryId: delivery.id,
          workerId,
          now,
          leaseDurationMs: LEASE_MS,
        }),
      ),
    );
    const results = await Promise.all(attempts);

    const successesByDelivery = new Map<string, number>();
    for (const result of results) {
      if (!result) continue;
      successesByDelivery.set(result.id, (successesByDelivery.get(result.id) ?? 0) + 1);
    }

    expect(successesByDelivery.size).toBe(50); // every delivery claimed exactly once
    expect([...successesByDelivery.values()].every((count) => count === 1)).toBe(true);
  });
});

describe('renewDeliveryLease', () => {
  it('allows the owning worker to renew', async () => {
    const now = new Date();
    const delivery = await insertDelivery({ nextAttemptAt: new Date(now.getTime() - 1000) });
    const claimed = await claimPendingDelivery(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      now,
      leaseDurationMs: LEASE_MS,
    });

    const newExpiry = new Date(now.getTime() + LEASE_MS * 2);
    const renewed = await renewDeliveryLease(handle.db, {
      deliveryId: claimed!.id,
      workerId: 'worker-a',
      newLeaseExpiresAt: newExpiry,
    });

    expect(renewed).toBe(true);
    const [row] = await handle.db.select().from(deliveries).where(eqId(delivery.id));
    expect(row!.leaseExpiresAt?.getTime()).toBe(newExpiry.getTime());
  });

  it('rejects renewal from a worker that does not own the lease', async () => {
    const now = new Date();
    const delivery = await insertDelivery({ nextAttemptAt: new Date(now.getTime() - 1000) });
    await claimPendingDelivery(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      now,
      leaseDurationMs: LEASE_MS,
    });

    const renewed = await renewDeliveryLease(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-b',
      newLeaseExpiresAt: new Date(now.getTime() + LEASE_MS * 2),
    });

    expect(renewed).toBe(false);
    const [row] = await handle.db.select().from(deliveries).where(eqId(delivery.id));
    expect(row!.leaseOwner).toBe('worker-a'); // unchanged
  });

  it('rejects renewal for a delivery that is not in_flight', async () => {
    const now = new Date();
    const delivery = await insertDelivery({ nextAttemptAt: new Date(now.getTime() - 1000) });

    const renewed = await renewDeliveryLease(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      newLeaseExpiresAt: new Date(now.getTime() + LEASE_MS),
    });

    expect(renewed).toBe(false);
  });
});

describe('recoverExpiredLeases', () => {
  it('recovers an expired in_flight delivery to pending, clearing the lease', async () => {
    const now = new Date();
    const delivery = await insertDelivery({
      status: 'in_flight',
      nextAttemptAt: null,
      leaseOwner: 'worker-a',
      leaseExpiresAt: new Date(now.getTime() - 1000), // already expired
    });

    const recoveredIds = await recoverExpiredLeases(handle.db, { now, limit: 100 });

    expect(recoveredIds).toEqual([delivery.id]);
    const [row] = await handle.db.select().from(deliveries).where(eqId(delivery.id));
    expect(row!.status).toBe('pending');
    expect(row!.leaseOwner).toBeNull();
    expect(row!.leaseExpiresAt).toBeNull();
    expect(row!.nextAttemptAt?.getTime()).toBe(now.getTime());
  });

  it('does NOT increment attempt_count', async () => {
    const now = new Date();
    const delivery = await insertDelivery({
      status: 'in_flight',
      nextAttemptAt: null,
      leaseOwner: 'worker-a',
      leaseExpiresAt: new Date(now.getTime() - 1000),
      attemptCount: 3,
    });

    await recoverExpiredLeases(handle.db, { now, limit: 100 });

    const [row] = await handle.db.select().from(deliveries).where(eqId(delivery.id));
    expect(row!.attemptCount).toBe(3);
  });

  it('does not recover a delivery whose lease has not expired', async () => {
    const now = new Date();
    const delivery = await insertDelivery({
      status: 'in_flight',
      nextAttemptAt: null,
      leaseOwner: 'worker-a',
      leaseExpiresAt: new Date(now.getTime() + 60_000), // not yet expired
    });

    const recoveredIds = await recoverExpiredLeases(handle.db, { now, limit: 100 });

    expect(recoveredIds).toEqual([]);
    const [row] = await handle.db.select().from(deliveries).where(eqId(delivery.id));
    expect(row!.status).toBe('in_flight');
  });

  it('respects the limit, leaving the remainder for a later run', async () => {
    const now = new Date();
    const expiredAt = new Date(now.getTime() - 1000);
    await Promise.all(
      Array.from({ length: 5 }, () =>
        insertDelivery({
          status: 'in_flight',
          nextAttemptAt: null,
          leaseOwner: 'worker-a',
          leaseExpiresAt: expiredAt,
        }),
      ),
    );

    const firstBatch = await recoverExpiredLeases(handle.db, { now, limit: 2 });
    expect(firstBatch).toHaveLength(2);

    const secondBatch = await recoverExpiredLeases(handle.db, { now, limit: 100 });
    expect(secondBatch).toHaveLength(3);
  });

  it('renewal/recovery race: a lease renewed just before recovery runs is never stolen', async () => {
    const now = new Date();
    const delivery = await insertDelivery({
      status: 'in_flight',
      nextAttemptAt: null,
      leaseOwner: 'worker-a',
      leaseExpiresAt: new Date(now.getTime() - 1000), // expired per the OLD value
    });

    // The owning worker renews just in time...
    const renewed = await renewDeliveryLease(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      newLeaseExpiresAt: new Date(now.getTime() + 60_000),
    });
    expect(renewed).toBe(true);

    // ...so recovery, running immediately after with the same `now`,
    // must not steal it — it re-checks the CURRENT (renewed) expiry, not
    // a stale read from before the renewal.
    const recoveredIds = await recoverExpiredLeases(handle.db, { now, limit: 100 });

    expect(recoveredIds).toEqual([]);
    const [row] = await handle.db.select().from(deliveries).where(eqId(delivery.id));
    expect(row!.status).toBe('in_flight');
    expect(row!.leaseOwner).toBe('worker-a');
  });

  it('is safe under concurrent reaper calls: no delivery is recovered twice', async () => {
    const now = new Date();
    const expiredAt = new Date(now.getTime() - 1000);
    const created = await Promise.all(
      Array.from({ length: 20 }, () =>
        insertDelivery({
          status: 'in_flight',
          nextAttemptAt: null,
          leaseOwner: 'worker-a',
          leaseExpiresAt: expiredAt,
        }),
      ),
    );

    const results = await Promise.all(
      Array.from({ length: 4 }, () => recoverExpiredLeases(handle.db, { now, limit: 10 })),
    );

    const allRecovered = results.flat();
    expect(allRecovered).toHaveLength(20);
    expect(new Set(allRecovered).size).toBe(20); // no duplicates across concurrent calls
    expect(new Set(allRecovered)).toEqual(new Set(created.map((d) => d.id)));
  });
});

describe('crash recovery lifecycle (end-to-end)', () => {
  it('Worker A claims, crashes (no renewal), lease expires, recovery runs, Worker B claims it', async () => {
    const now = new Date();
    const delivery = await insertDelivery({ nextAttemptAt: new Date(now.getTime() - 1000) });

    // Worker A claims.
    const claimedByA = await claimPendingDelivery(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      now,
      leaseDurationMs: LEASE_MS,
    });
    expect(claimedByA).not.toBeNull();

    // Worker A crashes — no renewal, no attempt result. Time passes
    // beyond the lease.
    const afterLeaseExpiry = new Date(now.getTime() + LEASE_MS + 1000);

    // A second worker cannot claim it yet — still in_flight per A's lease.
    const prematureClaim = await claimPendingDelivery(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-b',
      now: afterLeaseExpiry,
      leaseDurationMs: LEASE_MS,
    });
    expect(prematureClaim).toBeNull();

    // Recovery runs and notices the expired lease.
    const recovered = await recoverExpiredLeases(handle.db, {
      now: afterLeaseExpiry,
      limit: 100,
    });
    expect(recovered).toEqual([delivery.id]);

    // Now Worker B can claim it — and the crash never counted as an attempt.
    const claimedByB = await claimPendingDelivery(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-b',
      now: afterLeaseExpiry,
      leaseDurationMs: LEASE_MS,
    });
    expect(claimedByB).not.toBeNull();
    expect(claimedByB!.leaseOwner).toBe('worker-b');
    expect(claimedByB!.attemptCount).toBe(0);
  });
});

describe('releaseDeliveryLease', () => {
  it('releases an owned in_flight delivery back to pending with the given next_attempt_at, no attempt recorded', async () => {
    const now = new Date();
    const delivery = await insertDelivery({ nextAttemptAt: new Date(now.getTime() - 1000) });
    const claimed = await claimPendingDelivery(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      now,
      leaseDurationMs: LEASE_MS,
    });
    expect(claimed).not.toBeNull();

    const rescheduleAt = new Date(now.getTime() + 2000);
    const released = await releaseDeliveryLease(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      nextAttemptAt: rescheduleAt,
    });
    expect(released).toBe(true);

    const [row] = await handle.db.select().from(deliveries).where(eqId(delivery.id));
    expect(row!.status).toBe('pending');
    expect(row!.nextAttemptAt?.getTime()).toBe(rescheduleAt.getTime());
    expect(row!.leaseOwner).toBeNull();
    expect(row!.leaseExpiresAt).toBeNull();
    expect(row!.attemptCount).toBe(0); // admission rejection is never an attempt
  });

  it('rejects release by a non-owning worker', async () => {
    const now = new Date();
    const delivery = await insertDelivery({ nextAttemptAt: new Date(now.getTime() - 1000) });
    await claimPendingDelivery(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      now,
      leaseDurationMs: LEASE_MS,
    });

    const released = await releaseDeliveryLease(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-b',
      nextAttemptAt: new Date(now.getTime() + 1000),
    });
    expect(released).toBe(false);

    const [row] = await handle.db.select().from(deliveries).where(eqId(delivery.id));
    expect(row!.status).toBe('in_flight');
    expect(row!.leaseOwner).toBe('worker-a');
  });

  it('rejects release of a delivery that is not in_flight', async () => {
    const delivery = await insertDelivery({ status: 'pending', nextAttemptAt: new Date() });

    const released = await releaseDeliveryLease(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      nextAttemptAt: new Date(),
    });
    expect(released).toBe(false);
  });
});

function eqId(id: string) {
  return eq(deliveries.id, id);
}
