import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { RelayDbHandle } from '../client.js';
import {
  attempts,
  deliveries,
  destinations,
  events,
  projects,
  replayRequests,
  sources,
} from '../schema.js';
import { createIsolatedTestDb } from '../test-support.js';
import { replayDelivery } from './replay.js';

/**
 * Real-PostgreSQL tests for replay (docs/04-DELIVERY-ENGINE.md "Replay",
 * ADR-007). This is where the idempotency/atomicity guarantees are
 * proven directly, including under real concurrency.
 */
let handle: RelayDbHandle;
let teardown: () => Promise<void>;

beforeAll(async () => {
  ({ handle, teardown } = await createIsolatedTestDb('replay'));
  await migrate(handle.db, { migrationsFolder: './migrations' });
}, 30_000);

afterAll(async () => {
  await teardown();
});

beforeEach(async () => {
  await handle.pool.query(
    'TRUNCATE TABLE replay_requests, attempts, deliveries, events, destinations, sources, projects CASCADE;',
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
      body: Buffer.from('{"hello":"world"}'),
      bodySize: 18,
      signatureValid: null,
    })
    .returning();
  return row!;
}
async function setup(deliveryOverrides: Partial<typeof deliveries.$inferInsert> = {}) {
  const project = await insertProject();
  const source = await insertSource(project.id);
  const destination = await insertDestination(project.id);
  const event = await insertEvent(project.id, source.id);
  const [delivery] = await handle.db
    .insert(deliveries)
    .values({
      eventId: event.id,
      destinationId: destination.id,
      status: 'dead',
      attemptCount: 8,
      completedAt: new Date(),
      ...deliveryOverrides,
    })
    .returning();
  return { project, source, destination, event, delivery: delivery! };
}

describe('replayDelivery: eligibility', () => {
  it('replays a dead delivery', async () => {
    const { project, delivery } = await setup({ status: 'dead' });

    const result = await replayDelivery(handle.db, {
      originalDeliveryId: delivery.id,
      projectId: project.id,
      idempotencyKey: randomUUID(),
      now: new Date(),
    });

    expect(result.outcome).toBe('replayed');
    if (result.outcome !== 'replayed') throw new Error('expected replayed');
    expect(result.delivery.status).toBe('pending');
    expect(result.idempotent).toBe(false);
  });

  it('replays a failed delivery', async () => {
    const { project, delivery } = await setup({ status: 'failed', completedAt: new Date() });

    const result = await replayDelivery(handle.db, {
      originalDeliveryId: delivery.id,
      projectId: project.id,
      idempotencyKey: randomUUID(),
      now: new Date(),
    });

    expect(result.outcome).toBe('replayed');
  });

  it.each(['pending', 'in_flight', 'succeeded', 'paused'] as const)(
    'rejects replaying a %s delivery',
    async (status) => {
      const overrides: Partial<typeof deliveries.$inferInsert> =
        status === 'in_flight'
          ? {
              status,
              leaseOwner: 'worker-a',
              leaseExpiresAt: new Date(Date.now() + 30_000),
              completedAt: null,
              attemptCount: 0,
            }
          : status === 'succeeded'
            ? { status, completedAt: new Date(), attemptCount: 1 }
            : status === 'pending'
              ? { status, nextAttemptAt: new Date(), completedAt: null, attemptCount: 0 }
              : { status, completedAt: null, attemptCount: 0 }; // paused

      const { project, delivery } = await setup(overrides);

      const result = await replayDelivery(handle.db, {
        originalDeliveryId: delivery.id,
        projectId: project.id,
        idempotencyKey: randomUUID(),
        now: new Date(),
      });

      expect(result).toEqual({ outcome: 'not_eligible', currentStatus: status });
    },
  );

  it('returns not_found for a nonexistent delivery', async () => {
    const project = await insertProject();
    const result = await replayDelivery(handle.db, {
      originalDeliveryId: '00000000-0000-0000-0000-000000000000',
      projectId: project.id,
      idempotencyKey: randomUUID(),
      now: new Date(),
    });
    expect(result).toEqual({ outcome: 'not_found' });
  });

  it('returns not_found (not a project-leak) for a delivery belonging to a different project', async () => {
    const { delivery } = await setup({ status: 'dead' });
    const otherProject = await insertProject();

    const result = await replayDelivery(handle.db, {
      originalDeliveryId: delivery.id,
      projectId: otherProject.id,
      idempotencyKey: randomUUID(),
      now: new Date(),
    });
    expect(result).toEqual({ outcome: 'not_found' });
  });
});

describe('replayDelivery: new delivery data', () => {
  it('creates a new delivery referencing the same event and destination, with attempt_count 0', async () => {
    const { project, event, destination, delivery } = await setup({ status: 'dead' });

    const result = await replayDelivery(handle.db, {
      originalDeliveryId: delivery.id,
      projectId: project.id,
      idempotencyKey: randomUUID(),
      now: new Date(),
    });
    if (result.outcome !== 'replayed') throw new Error('expected replayed');

    expect(result.delivery.id).not.toBe(delivery.id);
    expect(result.delivery.eventId).toBe(event.id);
    expect(result.delivery.destinationId).toBe(destination.id);
    expect(result.delivery.attemptCount).toBe(0);
    expect(result.delivery.status).toBe('pending');
    expect(result.delivery.leaseOwner).toBeNull();
    expect(result.delivery.leaseExpiresAt).toBeNull();
    expect(result.delivery.completedAt).toBeNull();
    expect(result.delivery.nextAttemptAt).not.toBeNull();
    expect(result.delivery.replayedFrom).toBe(delivery.id);
  });

  it('does not duplicate the event — no second event row is created', async () => {
    const { project, delivery } = await setup({ status: 'dead' });
    const eventsBefore = await handle.db.select().from(events);

    await replayDelivery(handle.db, {
      originalDeliveryId: delivery.id,
      projectId: project.id,
      idempotencyKey: randomUUID(),
      now: new Date(),
    });

    const eventsAfter = await handle.db.select().from(events);
    expect(eventsAfter).toHaveLength(eventsBefore.length);
  });

  it('leaves the original delivery and its attempt history completely unchanged', async () => {
    const { project, delivery } = await setup({ status: 'dead', attemptCount: 8 });
    await handle.db.insert(attempts).values({
      deliveryId: delivery.id,
      attemptNumber: 1,
      statusCode: 500,
      error: null,
    });

    await replayDelivery(handle.db, {
      originalDeliveryId: delivery.id,
      projectId: project.id,
      idempotencyKey: randomUUID(),
      now: new Date(),
    });

    const [originalAfter] = await handle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));
    expect(originalAfter!.status).toBe('dead');
    expect(originalAfter!.attemptCount).toBe(8);

    const originalAttempts = await handle.db
      .select()
      .from(attempts)
      .where(eq(attempts.deliveryId, delivery.id));
    expect(originalAttempts).toHaveLength(1);
  });
});

describe('replayDelivery: replay-of-replay lineage (ADR-007)', () => {
  it('preserves the root original across a chain: D3.replayedFrom = D1, not D2', async () => {
    const { project, delivery: d1 } = await setup({ status: 'dead' });

    const r1 = await replayDelivery(handle.db, {
      originalDeliveryId: d1.id,
      projectId: project.id,
      idempotencyKey: randomUUID(),
      now: new Date(),
    });
    if (r1.outcome !== 'replayed') throw new Error('expected replayed');
    const d2 = r1.delivery;
    expect(d2.replayedFrom).toBe(d1.id);

    // D2 must be dead/failed to be replayable again.
    await handle.db.update(deliveries).set({ status: 'dead' }).where(eq(deliveries.id, d2.id));

    const r2 = await replayDelivery(handle.db, {
      originalDeliveryId: d2.id,
      projectId: project.id,
      idempotencyKey: randomUUID(),
      now: new Date(),
    });
    if (r2.outcome !== 'replayed') throw new Error('expected replayed');
    const d3 = r2.delivery;

    expect(d3.replayedFrom).toBe(d1.id); // root, not d2.id
  });
});

describe('replayDelivery: idempotency', () => {
  it('the same idempotency key replayed twice produces exactly one replay delivery', async () => {
    const { project, delivery } = await setup({ status: 'dead' });
    const key = randomUUID();

    const first = await replayDelivery(handle.db, {
      originalDeliveryId: delivery.id,
      projectId: project.id,
      idempotencyKey: key,
      now: new Date(),
    });
    const second = await replayDelivery(handle.db, {
      originalDeliveryId: delivery.id,
      projectId: project.id,
      idempotencyKey: key,
      now: new Date(),
    });

    if (first.outcome !== 'replayed' || second.outcome !== 'replayed') {
      throw new Error('expected both replayed');
    }
    expect(first.delivery.id).toBe(second.delivery.id);
    expect(first.idempotent).toBe(false);
    expect(second.idempotent).toBe(true);

    const allDeliveries = await handle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.replayedFrom, delivery.id));
    expect(allDeliveries).toHaveLength(1); // no orphaned second delivery row
  });

  it('different idempotency keys produce separate replay deliveries', async () => {
    const { project, delivery } = await setup({ status: 'dead' });

    const first = await replayDelivery(handle.db, {
      originalDeliveryId: delivery.id,
      projectId: project.id,
      idempotencyKey: randomUUID(),
      now: new Date(),
    });
    const second = await replayDelivery(handle.db, {
      originalDeliveryId: delivery.id,
      projectId: project.id,
      idempotencyKey: randomUUID(),
      now: new Date(),
    });

    if (first.outcome !== 'replayed' || second.outcome !== 'replayed') {
      throw new Error('expected both replayed');
    }
    expect(first.delivery.id).not.toBe(second.delivery.id);
  });

  it('concurrent requests with the same idempotency key produce exactly one replay (real race)', async () => {
    const { project, delivery } = await setup({ status: 'dead' });
    const key = randomUUID();

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        replayDelivery(handle.db, {
          originalDeliveryId: delivery.id,
          projectId: project.id,
          idempotencyKey: key,
          now: new Date(),
        }),
      ),
    );

    const replayed = results.filter((r) => r.outcome === 'replayed');
    expect(replayed).toHaveLength(10);
    const deliveryIds = new Set(
      replayed.map((r) => (r.outcome === 'replayed' ? r.delivery.id : '')),
    );
    expect(deliveryIds.size).toBe(1); // all 10 calls agree on the same delivery

    const allNewDeliveries = await handle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.replayedFrom, delivery.id));
    expect(allNewDeliveries).toHaveLength(1); // no duplicate/orphaned rows despite the race

    const idempotentCount = replayed.filter((r) => r.outcome === 'replayed' && r.idempotent).length;
    expect(idempotentCount).toBe(9); // exactly one winner, nine idempotent returns
  });

  it('idempotency is enforced at the database level — the record survives independent of any in-memory state', async () => {
    const { project, delivery } = await setup({ status: 'dead' });
    const key = randomUUID();

    const first = await replayDelivery(handle.db, {
      originalDeliveryId: delivery.id,
      projectId: project.id,
      idempotencyKey: key,
      now: new Date(),
    });
    if (first.outcome !== 'replayed') throw new Error('expected replayed');

    // Simulate a fresh process (no in-memory state) by querying the
    // durable table directly, exactly as replayDelivery's conflict path
    // does internally.
    const [record] = await handle.db
      .select()
      .from(replayRequests)
      .where(
        and(
          eq(replayRequests.originalDeliveryId, delivery.id),
          eq(replayRequests.idempotencyKey, key),
        ),
      );
    expect(record).toBeDefined();
    expect(record!.replayDeliveryId).toBe(first.delivery.id);
  });
});
