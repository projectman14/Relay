import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { RelayDbHandle } from '../client.js';
import { attempts, deliveries, destinations, events, projects, sources } from '../schema.js';
import { createIsolatedTestDb } from '../test-support.js';
import {
  findDeliveryForProject,
  getDeliveryEventPayload,
  listAttemptsForDelivery,
  listDeliveriesForProject,
  listDlqEntries,
} from './inspection.js';

/**
 * Real-PostgreSQL tests for operator delivery inspection, attempt
 * pagination, payload retrieval, and DLQ listing (docs/05-API.md
 * "Deliveries", "DLQ"). Project-scoping (the "not found OR not yours"
 * rule) is the correctness-critical property proven here.
 */
let handle: RelayDbHandle;
let teardown: () => Promise<void>;

beforeAll(async () => {
  ({ handle, teardown } = await createIsolatedTestDb('inspection'));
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

async function insertProject(name = 'p') {
  const [row] = await handle.db.insert(projects).values({ name }).returning();
  return row!;
}
async function insertSource(projectId: string) {
  const [row] = await handle.db
    .insert(sources)
    .values({ projectId, name: 's', provider: 'generic' })
    .returning();
  return row!;
}
async function insertDestination(
  projectId: string,
  overrides: Partial<typeof destinations.$inferInsert> = {},
) {
  const [row] = await handle.db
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
  const [row] = await handle.db
    .insert(events)
    .values({
      id: fakeUlid(),
      projectId,
      sourceId,
      method: 'POST',
      headers: { 'x-test': 'abc', authorization: 'Bearer secret' },
      body: Buffer.from('{"hello":"world"}'),
      bodySize: 18,
      contentType: 'application/json',
      signatureValid: true,
    })
    .returning();
  return row!;
}
async function insertDelivery(
  eventId: string,
  destinationId: string,
  overrides: Partial<typeof deliveries.$inferInsert> = {},
) {
  const [row] = await handle.db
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
  const [row] = await handle.db
    .insert(attempts)
    .values({ deliveryId, attemptNumber, statusCode: 200, ...overrides })
    .returning();
  return row!;
}

describe('findDeliveryForProject', () => {
  it('fetches an existing delivery with its event and destination', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id);

    const result = await findDeliveryForProject(handle.db, {
      deliveryId: delivery.id,
      projectId: project.id,
    });

    expect(result).not.toBeNull();
    expect(result!.delivery.id).toBe(delivery.id);
    expect(result!.event.id).toBe(event.id);
    expect(result!.destination.id).toBe(destination.id);
  });

  it('returns null for a nonexistent delivery', async () => {
    const project = await insertProject();
    const result = await findDeliveryForProject(handle.db, {
      deliveryId: '00000000-0000-0000-0000-000000000000',
      projectId: project.id,
    });
    expect(result).toBeNull();
  });

  it('returns null for a delivery belonging to another project (no existence leak)', async () => {
    const projectA = await insertProject('a');
    const projectB = await insertProject('b');
    const source = await insertSource(projectA.id);
    const destination = await insertDestination(projectA.id);
    const event = await insertEvent(projectA.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id);

    const result = await findDeliveryForProject(handle.db, {
      deliveryId: delivery.id,
      projectId: projectB.id,
    });
    expect(result).toBeNull();
  });
});

describe('listAttemptsForDelivery', () => {
  it('returns attempts newest-first, paginated with a stable keyset cursor', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id);
    for (let i = 1; i <= 5; i++) {
      await insertAttempt(delivery.id, i, { statusCode: 500 });
    }

    const page1 = await listAttemptsForDelivery(handle.db, { deliveryId: delivery.id, limit: 2 });
    expect(page1.map((a) => a.attemptNumber)).toEqual([5, 4]);

    const page2 = await listAttemptsForDelivery(handle.db, {
      deliveryId: delivery.id,
      limit: 2,
      cursor: page1[page1.length - 1]!.attemptNumber,
    });
    expect(page2.map((a) => a.attemptNumber)).toEqual([3, 2]);

    const page3 = await listAttemptsForDelivery(handle.db, {
      deliveryId: delivery.id,
      limit: 2,
      cursor: page2[page2.length - 1]!.attemptNumber,
    });
    expect(page3.map((a) => a.attemptNumber)).toEqual([1]);
  });

  it('bounds the result to the requested limit regardless of how many attempts exist', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id);
    for (let i = 1; i <= 20; i++) {
      await insertAttempt(delivery.id, i);
    }

    const page = await listAttemptsForDelivery(handle.db, { deliveryId: delivery.id, limit: 5 });
    expect(page).toHaveLength(5);
  });
});

describe('getDeliveryEventPayload', () => {
  it('returns the exact original raw bytes and content type', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id);

    const payload = await getDeliveryEventPayload(handle.db, {
      deliveryId: delivery.id,
      projectId: project.id,
    });

    expect(payload).not.toBeNull();
    expect(payload!.body.toString()).toBe('{"hello":"world"}');
    expect(payload!.contentType).toBe('application/json');
  });

  it('returns null for a delivery belonging to another project', async () => {
    const projectA = await insertProject('a');
    const projectB = await insertProject('b');
    const source = await insertSource(projectA.id);
    const destination = await insertDestination(projectA.id);
    const event = await insertEvent(projectA.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id);

    const payload = await getDeliveryEventPayload(handle.db, {
      deliveryId: delivery.id,
      projectId: projectB.id,
    });
    expect(payload).toBeNull();
  });
});

describe('listDlqEntries', () => {
  it('lists only dead deliveries, newest first, with last-attempt info', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    const pending = await insertDelivery(event.id, destination.id, { status: 'pending' });
    const succeeded = await insertDelivery(event.id, destination.id, {
      status: 'succeeded',
      completedAt: new Date(),
    });
    const dead1 = await insertDelivery(event.id, destination.id, {
      status: 'dead',
      completedAt: new Date(Date.now() - 2000),
      attemptCount: 8,
    });
    await insertAttempt(dead1.id, 1, { statusCode: 500, error: null });
    await insertAttempt(dead1.id, 2, { statusCode: 503, error: 'server error' });

    const dead2 = await insertDelivery(event.id, destination.id, {
      status: 'dead',
      completedAt: new Date(),
      attemptCount: 3,
    });

    const results = await listDlqEntries(handle.db, { projectId: project.id, limit: 10 });

    const ids = results.map((r) => r.delivery.id);
    expect(ids).toContain(dead1.id);
    expect(ids).toContain(dead2.id);
    expect(ids).not.toContain(pending.id);
    expect(ids).not.toContain(succeeded.id);
    expect(ids[0]).toBe(dead2.id); // newest first

    const dead1Entry = results.find((r) => r.delivery.id === dead1.id)!;
    expect(dead1Entry.lastAttempt?.attemptNumber).toBe(2);
    expect(dead1Entry.lastAttempt?.statusCode).toBe(503);
    expect(dead1Entry.event.id).toBe(event.id);
    expect(dead1Entry.destination.id).toBe(destination.id);
  });

  it('paginates via keyset cursor', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    const created = [];
    for (let i = 0; i < 5; i++) {
      created.push(
        await insertDelivery(event.id, destination.id, {
          status: 'dead',
          completedAt: new Date(),
        }),
      );
    }

    const page1 = await listDlqEntries(handle.db, { projectId: project.id, limit: 2 });
    expect(page1).toHaveLength(2);

    const last = page1[page1.length - 1]!.delivery;
    const page2 = await listDlqEntries(handle.db, {
      projectId: project.id,
      limit: 2,
      cursor: { createdAt: last.createdAt, id: last.id },
    });
    expect(page2).toHaveLength(2);

    const page1Ids = new Set(page1.map((r) => r.delivery.id));
    const page2Ids = new Set(page2.map((r) => r.delivery.id));
    for (const id of page2Ids) expect(page1Ids.has(id)).toBe(false); // no overlap
  });

  it('filters by destinationId', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destA = await insertDestination(project.id, { name: 'a' });
    const destB = await insertDestination(project.id, { name: 'b' });
    const event = await insertEvent(project.id, source.id);

    const deadA = await insertDelivery(event.id, destA.id, {
      status: 'dead',
      completedAt: new Date(),
    });
    await insertDelivery(event.id, destB.id, { status: 'dead', completedAt: new Date() });

    const results = await listDlqEntries(handle.db, {
      projectId: project.id,
      limit: 10,
      destinationId: destA.id,
    });
    expect(results.map((r) => r.delivery.id)).toEqual([deadA.id]);
  });

  it('filters by sourceId', async () => {
    const project = await insertProject();
    const sourceA = await insertSource(project.id);
    const sourceB = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const eventA = await insertEvent(project.id, sourceA.id);
    const eventB = await insertEvent(project.id, sourceB.id);

    const deadA = await insertDelivery(eventA.id, destination.id, {
      status: 'dead',
      completedAt: new Date(),
    });
    await insertDelivery(eventB.id, destination.id, { status: 'dead', completedAt: new Date() });

    const results = await listDlqEntries(handle.db, {
      projectId: project.id,
      limit: 10,
      sourceId: sourceA.id,
    });
    expect(results.map((r) => r.delivery.id)).toEqual([deadA.id]);
  });

  it("never returns another project's dead deliveries", async () => {
    const projectA = await insertProject('a');
    const projectB = await insertProject('b');
    const sourceA = await insertSource(projectA.id);
    const destA = await insertDestination(projectA.id);
    const eventA = await insertEvent(projectA.id, sourceA.id);
    await insertDelivery(eventA.id, destA.id, { status: 'dead', completedAt: new Date() });

    const results = await listDlqEntries(handle.db, { projectId: projectB.id, limit: 10 });
    expect(results).toHaveLength(0);
  });

  it('respects the limit even with a much larger dead set (bounded, not unbounded)', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    for (let i = 0; i < 30; i++) {
      await insertDelivery(event.id, destination.id, { status: 'dead', completedAt: new Date() });
    }

    const results = await listDlqEntries(handle.db, { projectId: project.id, limit: 10 });
    expect(results).toHaveLength(10);
  });
});

describe('listDeliveriesForProject', () => {
  it('with no status filter, returns deliveries in every status, newest first', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    const pending = await insertDelivery(event.id, destination.id, { status: 'pending' });
    const succeeded = await insertDelivery(event.id, destination.id, {
      status: 'succeeded',
      completedAt: new Date(),
    });
    const dead = await insertDelivery(event.id, destination.id, {
      status: 'dead',
      completedAt: new Date(),
    });

    const results = await listDeliveriesForProject(handle.db, { projectId: project.id, limit: 10 });
    expect(results.map((r) => r.delivery.id)).toEqual([dead.id, succeeded.id, pending.id]);
  });

  it('narrows to one status when given', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    await insertDelivery(event.id, destination.id, { status: 'pending' });
    const failed = await insertDelivery(event.id, destination.id, {
      status: 'failed',
      completedAt: new Date(),
    });

    const results = await listDeliveriesForProject(handle.db, {
      projectId: project.id,
      limit: 10,
      status: 'failed',
    });
    expect(results.map((r) => r.delivery.id)).toEqual([failed.id]);
  });

  it("never returns another project's deliveries", async () => {
    const projectA = await insertProject('a');
    const projectB = await insertProject('b');
    const sourceA = await insertSource(projectA.id);
    const destA = await insertDestination(projectA.id);
    const eventA = await insertEvent(projectA.id, sourceA.id);
    await insertDelivery(eventA.id, destA.id, { status: 'pending' });

    const results = await listDeliveriesForProject(handle.db, {
      projectId: projectB.id,
      limit: 10,
    });
    expect(results).toHaveLength(0);
  });

  it('respects the limit even with a much larger delivery set (bounded, not unbounded)', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    for (let i = 0; i < 30; i++) {
      await insertDelivery(event.id, destination.id, { status: 'pending' });
    }

    const results = await listDeliveriesForProject(handle.db, { projectId: project.id, limit: 10 });
    expect(results).toHaveLength(10);
  });

  it('supports keyset pagination with no overlap between pages', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    for (let i = 0; i < 5; i++) {
      await insertDelivery(event.id, destination.id, { status: 'pending' });
    }

    const page1 = await listDeliveriesForProject(handle.db, { projectId: project.id, limit: 2 });
    expect(page1).toHaveLength(2);
    const cursor = { createdAt: page1[1]!.delivery.createdAt, id: page1[1]!.delivery.id };
    const page2 = await listDeliveriesForProject(handle.db, {
      projectId: project.id,
      limit: 2,
      cursor,
    });
    expect(page2).toHaveLength(2);

    const ids1 = new Set(page1.map((r) => r.delivery.id));
    const ids2 = new Set(page2.map((r) => r.delivery.id));
    for (const id of ids2) expect(ids1.has(id)).toBe(false);
  });

  it('includes the most recent attempt summary', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id, { status: 'failed' });
    await insertAttempt(delivery.id, 1, { statusCode: 500 });
    await insertAttempt(delivery.id, 2, { statusCode: 502 });

    const results = await listDeliveriesForProject(handle.db, { projectId: project.id, limit: 10 });
    expect(results[0]!.lastAttempt?.attemptNumber).toBe(2);
    expect(results[0]!.lastAttempt?.statusCode).toBe(502);
  });
});
