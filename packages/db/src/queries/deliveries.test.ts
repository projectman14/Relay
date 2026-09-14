import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { RelayDbHandle } from '../client.js';
import { deliveries, destinations, events, projects, sources } from '../schema.js';
import { createIsolatedTestDb } from '../test-support.js';
import { findDeliveryStatuses, findSchedulableDeliveries } from './deliveries.js';

function fakeUlid(): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const bytes = randomBytes(26);
  let out = '';
  for (let i = 0; i < 26; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
}

let handle: RelayDbHandle;
let teardown: () => Promise<void>;

beforeAll(async () => {
  ({ handle, teardown } = await createIsolatedTestDb('deliveries'));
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

describe('findSchedulableDeliveries', () => {
  it('returns only pending deliveries due at or before the horizon', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    const now = new Date('2026-01-01T00:00:00.000Z');
    const due = await insertDelivery(event.id, destination.id, {
      nextAttemptAt: new Date(now.getTime() - 1000),
    });
    await insertDelivery(event.id, destination.id, {
      nextAttemptAt: new Date(now.getTime() + 60_000), // not yet due
    });
    await insertDelivery(event.id, destination.id, {
      status: 'succeeded',
      nextAttemptAt: null,
      completedAt: now,
    }); // wrong status

    const results = await findSchedulableDeliveries(handle.db, { horizon: now, limit: 100 });
    expect(results.map((r) => r.id)).toEqual([due.id]);
  });

  it('orders by (next_attempt_at, id) and supports keyset pagination', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    const now = new Date('2026-01-01T00:10:00.000Z');

    const created = [];
    for (let i = 0; i < 5; i++) {
      created.push(
        await insertDelivery(event.id, destination.id, {
          nextAttemptAt: new Date(now.getTime() - (5 - i) * 1000),
        }),
      );
    }

    const page1 = await findSchedulableDeliveries(handle.db, { horizon: now, limit: 2 });
    expect(page1).toHaveLength(2);

    const page2 = await findSchedulableDeliveries(handle.db, {
      horizon: now,
      limit: 2,
      cursor: { nextAttemptAt: page1[1]!.nextAttemptAt, id: page1[1]!.id },
    });
    expect(page2).toHaveLength(2);

    const page3 = await findSchedulableDeliveries(handle.db, {
      horizon: now,
      limit: 2,
      cursor: { nextAttemptAt: page2[1]!.nextAttemptAt, id: page2[1]!.id },
    });
    expect(page3).toHaveLength(1);

    const allIds = [...page1, ...page2, ...page3].map((r) => r.id);
    expect(new Set(allIds).size).toBe(5); // no duplicates or gaps across pages
    expect(allIds.sort()).toEqual(created.map((d) => d.id).sort());
  });

  it('returns an empty array when nothing is due', async () => {
    const results = await findSchedulableDeliveries(handle.db, {
      horizon: new Date('2020-01-01T00:00:00.000Z'),
      limit: 10,
    });
    expect(results).toEqual([]);
  });
});

describe('findDeliveryStatuses', () => {
  it('maps delivery IDs to their current status', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    const pending = await insertDelivery(event.id, destination.id);
    const succeeded = await insertDelivery(event.id, destination.id, {
      status: 'succeeded',
      nextAttemptAt: null,
      completedAt: new Date(),
    });

    const statuses = await findDeliveryStatuses(handle.db, [pending.id, succeeded.id]);
    expect(statuses.get(pending.id)).toBe('pending');
    expect(statuses.get(succeeded.id)).toBe('succeeded');
  });

  it('omits IDs that do not exist', async () => {
    const statuses = await findDeliveryStatuses(handle.db, [
      '00000000-0000-0000-0000-000000000000',
    ]);
    expect(statuses.size).toBe(0);
  });

  it('returns an empty map for an empty input', async () => {
    const statuses = await findDeliveryStatuses(handle.db, []);
    expect(statuses.size).toBe(0);
  });
});
