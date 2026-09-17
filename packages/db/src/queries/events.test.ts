import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { RelayDbHandle } from '../client.js';
import { deliveries, destinations, events, projects, sources } from '../schema.js';
import { createIsolatedTestDb } from '../test-support.js';
import { findEventForProject, getEventPayload, listEventsForProject } from './events.js';
import { ingestEvent } from './ingest.js';

/**
 * Real-PostgreSQL tests for operator-facing event inspection
 * (docs/05-API.md "Events"). Project-scoping (the "not found OR not
 * yours" rule), keyset pagination, the `destinationId`/`deliveryStatus`
 * EXISTS-semantics, and the zero-delivery-event case (this file's whole
 * reason for existing) are the correctness-critical properties proven
 * here.
 */
let handle: RelayDbHandle;
let teardown: () => Promise<void>;

beforeAll(async () => {
  ({ handle, teardown } = await createIsolatedTestDb('events'));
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

/** Inserts an event directly (bypassing `ingestEvent`) for tests that
 * only need a bare event row — most of this file's tests, since ingest
 * transaction atomicity itself is already proven in `ingest.test.ts`. */
async function insertEvent(
  projectId: string,
  sourceId: string,
  overrides: Partial<typeof events.$inferInsert> = {},
) {
  const [row] = await handle.db
    .insert(events)
    .values({
      id: fakeUlid(),
      projectId,
      sourceId,
      method: 'POST',
      headers: { 'x-test': 'abc' },
      body: Buffer.from('{"hello":"world"}'),
      bodySize: 18,
      contentType: 'application/json',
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
  const [row] = await handle.db
    .insert(deliveries)
    .values({ eventId, destinationId, status: 'pending', nextAttemptAt: new Date(), ...overrides })
    .returning();
  return row!;
}

describe('listEventsForProject', () => {
  it('lists only the authenticated project’s events, newest first', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const source = await insertSource(project.id);
    const otherSource = await insertSource(other.id);
    const e1 = await insertEvent(project.id, source.id);
    const e2 = await insertEvent(project.id, source.id);
    await insertEvent(other.id, otherSource.id);

    const results = await listEventsForProject(handle.db, { projectId: project.id, limit: 10 });
    expect(results.map((r) => r.id).sort()).toEqual([e1.id, e2.id].sort());
  });

  it('respects the limit even with a much larger set (bounded, not unbounded), fetching limit+1', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    for (let i = 0; i < 15; i++) {
      await insertEvent(project.id, source.id);
    }

    const results = await listEventsForProject(handle.db, { projectId: project.id, limit: 5 });
    // limit+1 fetch: 6 rows returned so the caller can detect "more exist".
    expect(results).toHaveLength(6);
  });

  it('supports keyset pagination with no overlap between pages', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    for (let i = 0; i < 5; i++) {
      await insertEvent(project.id, source.id);
    }

    const page1All = await listEventsForProject(handle.db, { projectId: project.id, limit: 2 });
    const page1 = page1All.slice(0, 2);
    expect(page1).toHaveLength(2);
    const cursor = { receivedAt: page1[1]!.receivedAt, id: page1[1]!.id };
    const page2All = await listEventsForProject(handle.db, {
      projectId: project.id,
      limit: 2,
      cursor,
    });
    const page2 = page2All.slice(0, 2);
    expect(page2).toHaveLength(2);

    const ids1 = new Set(page1.map((r) => r.id));
    const ids2 = new Set(page2.map((r) => r.id));
    for (const id of ids2) expect(ids1.has(id)).toBe(false);
  });

  it('filters by sourceId', async () => {
    const project = await insertProject();
    const sourceA = await insertSource(project.id);
    const sourceB = await insertSource(project.id);
    const matching = await insertEvent(project.id, sourceA.id);
    await insertEvent(project.id, sourceB.id);

    const results = await listEventsForProject(handle.db, {
      projectId: project.id,
      limit: 10,
      sourceId: sourceA.id,
    });
    expect(results.map((r) => r.id)).toEqual([matching.id]);
  });

  it('filters by dedupKey', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const matching = await insertEvent(project.id, source.id, { dedupKey: 'abc-123' });
    await insertEvent(project.id, source.id, { dedupKey: 'other-key' });
    await insertEvent(project.id, source.id, { dedupKey: null });

    const results = await listEventsForProject(handle.db, {
      projectId: project.id,
      limit: 10,
      dedupKey: 'abc-123',
    });
    expect(results.map((r) => r.id)).toEqual([matching.id]);
  });

  it('filters by receivedAfter', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const old = await insertEvent(project.id, source.id, {
      receivedAt: new Date('2020-01-01T00:00:00Z'),
    });
    const recent = await insertEvent(project.id, source.id, {
      receivedAt: new Date('2026-01-01T00:00:00Z'),
    });

    const results = await listEventsForProject(handle.db, {
      projectId: project.id,
      limit: 10,
      receivedAfter: new Date('2025-01-01T00:00:00Z'),
    });
    expect(results.map((r) => r.id)).toEqual([recent.id]);
    expect(results.map((r) => r.id)).not.toContain(old.id);
  });

  it('filters by receivedBefore', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const old = await insertEvent(project.id, source.id, {
      receivedAt: new Date('2020-01-01T00:00:00Z'),
    });
    const recent = await insertEvent(project.id, source.id, {
      receivedAt: new Date('2026-01-01T00:00:00Z'),
    });

    const results = await listEventsForProject(handle.db, {
      projectId: project.id,
      limit: 10,
      receivedBefore: new Date('2025-01-01T00:00:00Z'),
    });
    expect(results.map((r) => r.id)).toEqual([old.id]);
    expect(results.map((r) => r.id)).not.toContain(recent.id);
  });

  describe('destinationId / deliveryStatus EXISTS semantics', () => {
    // Event E: delivery A -> destination X -> succeeded
    //          delivery B -> destination Y -> failed
    async function setupFanOutEvent() {
      const project = await insertProject();
      const source = await insertSource(project.id);
      const destX = await insertDestination(project.id, { name: 'X' });
      const destY = await insertDestination(project.id, { name: 'Y' });
      const event = await insertEvent(project.id, source.id);
      await insertDelivery(event.id, destX.id, { status: 'succeeded', completedAt: new Date() });
      await insertDelivery(event.id, destY.id, { status: 'failed' });
      return { project, event, destX, destY };
    }

    it('destinationId=X matches (event has a delivery to X)', async () => {
      const { project, event, destX } = await setupFanOutEvent();
      const results = await listEventsForProject(handle.db, {
        projectId: project.id,
        limit: 10,
        destinationId: destX.id,
      });
      expect(results.map((r) => r.id)).toContain(event.id);
    });

    it('deliveryStatus=failed matches (event has a failed delivery)', async () => {
      const { project, event } = await setupFanOutEvent();
      const results = await listEventsForProject(handle.db, {
        projectId: project.id,
        limit: 10,
        deliveryStatus: 'failed',
      });
      expect(results.map((r) => r.id)).toContain(event.id);
    });

    it('destinationId=X + deliveryStatus=failed does NOT match (no single delivery satisfies both)', async () => {
      const { project, destX } = await setupFanOutEvent();
      const results = await listEventsForProject(handle.db, {
        projectId: project.id,
        limit: 10,
        destinationId: destX.id,
        deliveryStatus: 'failed',
      });
      expect(results).toHaveLength(0);
    });

    it('destinationId=Y + deliveryStatus=failed DOES match (the same delivery satisfies both)', async () => {
      const { project, event, destY } = await setupFanOutEvent();
      const results = await listEventsForProject(handle.db, {
        projectId: project.id,
        limit: 10,
        destinationId: destY.id,
        deliveryStatus: 'failed',
      });
      expect(results.map((r) => r.id)).toContain(event.id);
    });

    it('destinationId=X + deliveryStatus=succeeded DOES match (the same delivery satisfies both)', async () => {
      const { project, event, destX } = await setupFanOutEvent();
      const results = await listEventsForProject(handle.db, {
        projectId: project.id,
        limit: 10,
        destinationId: destX.id,
        deliveryStatus: 'succeeded',
      });
      expect(results.map((r) => r.id)).toContain(event.id);
    });

    it('destinationId=Y + deliveryStatus=succeeded does NOT match (Y is failed, not succeeded)', async () => {
      const { project, destY } = await setupFanOutEvent();
      const results = await listEventsForProject(handle.db, {
        projectId: project.id,
        limit: 10,
        destinationId: destY.id,
        deliveryStatus: 'succeeded',
      });
      expect(results).toHaveLength(0);
    });
  });

  it('never returns another project’s events even when filters would otherwise match', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const otherSource = await insertSource(other.id);
    await insertEvent(other.id, otherSource.id, { dedupKey: 'shared-key' });

    const results = await listEventsForProject(handle.db, {
      projectId: project.id,
      limit: 10,
      dedupKey: 'shared-key',
    });
    expect(results).toHaveLength(0);
  });
});

describe('findEventForProject', () => {
  it('returns the event with a bounded delivery summary', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id, { name: 'orders-webhook' });
    const event = await insertEvent(project.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id, {
      status: 'failed',
      attemptCount: 3,
    });

    const found = await findEventForProject(handle.db, {
      eventId: event.id,
      projectId: project.id,
    });
    expect(found?.event.id).toBe(event.id);
    expect(found?.deliveries).toHaveLength(1);
    expect(found?.deliveries[0]).toEqual({
      deliveryId: delivery.id,
      destinationId: destination.id,
      destinationName: 'orders-webhook',
      status: 'failed',
      attemptCount: 3,
    });
  });

  it('returns multiple delivery summaries for a fanned-out event', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destX = await insertDestination(project.id, { name: 'X' });
    const destY = await insertDestination(project.id, { name: 'Y' });
    const event = await insertEvent(project.id, source.id);
    await insertDelivery(event.id, destX.id, { status: 'succeeded', completedAt: new Date() });
    await insertDelivery(event.id, destY.id, { status: 'failed' });

    const found = await findEventForProject(handle.db, {
      eventId: event.id,
      projectId: project.id,
    });
    expect(found?.deliveries).toHaveLength(2);
    expect(found?.deliveries.map((d) => d.status).sort()).toEqual(['failed', 'succeeded']);
  });

  it('returns the event with an empty deliveries array when it has zero deliveries', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const event = await insertEvent(project.id, source.id);

    const found = await findEventForProject(handle.db, {
      eventId: event.id,
      projectId: project.id,
    });
    expect(found?.event.id).toBe(event.id);
    expect(found?.deliveries).toEqual([]);
  });

  it('returns null for an event belonging to another project (no existence leak)', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const otherSource = await insertSource(other.id);
    const event = await insertEvent(other.id, otherSource.id);

    const found = await findEventForProject(handle.db, {
      eventId: event.id,
      projectId: project.id,
    });
    expect(found).toBeNull();
  });

  it('returns null for a nonexistent event', async () => {
    const project = await insertProject();
    const found = await findEventForProject(handle.db, {
      eventId: fakeUlid(),
      projectId: project.id,
    });
    expect(found).toBeNull();
  });
});

describe('getEventPayload', () => {
  it('returns the exact original raw bytes and content type for a JSON payload', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const rawJson = '{"order_id":"o_123","total":42.5}';
    const event = await insertEvent(project.id, source.id, {
      body: Buffer.from(rawJson, 'utf8'),
      bodySize: Buffer.byteLength(rawJson),
      contentType: 'application/json',
    });

    const payload = await getEventPayload(handle.db, { eventId: event.id, projectId: project.id });
    expect(payload?.contentType).toBe('application/json');
    expect(payload?.body.toString('utf8')).toBe(rawJson);
  });

  it('preserves exact bytes for a non-JSON/binary payload (no UTF-8 normalization)', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const binaryBytes = Buffer.from([0x00, 0xff, 0x10, 0xab, 0xcd, 0x7f, 0x80]);
    const event = await insertEvent(project.id, source.id, {
      body: binaryBytes,
      bodySize: binaryBytes.length,
      contentType: 'application/octet-stream',
    });

    const payload = await getEventPayload(handle.db, { eventId: event.id, projectId: project.id });
    expect(payload?.contentType).toBe('application/octet-stream');
    expect(payload?.body.equals(binaryBytes)).toBe(true);
  });

  it('retrieves the payload for a zero-delivery event', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const rawBody = '{"no":"destinations configured"}';
    const event = await insertEvent(project.id, source.id, {
      body: Buffer.from(rawBody),
      bodySize: Buffer.byteLength(rawBody),
    });

    // Confirm zero deliveries exist for this event (the exact scenario
    // this endpoint exists to make inspectable).
    const deliveryRows = await handle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.eventId, event.id));
    expect(deliveryRows).toHaveLength(0);

    const payload = await getEventPayload(handle.db, { eventId: event.id, projectId: project.id });
    expect(payload?.body.toString('utf8')).toBe(rawBody);
  });

  it('returns null for an event belonging to another project', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const otherSource = await insertSource(other.id);
    const event = await insertEvent(other.id, otherSource.id);

    const payload = await getEventPayload(handle.db, { eventId: event.id, projectId: project.id });
    expect(payload).toBeNull();
  });

  it('returns null for a nonexistent event', async () => {
    const project = await insertProject();
    const payload = await getEventPayload(handle.db, {
      eventId: fakeUlid(),
      projectId: project.id,
    });
    expect(payload).toBeNull();
  });
});

describe('zero-delivery event, ingested via the real ingestEvent transaction', () => {
  it('is listable, gettable, and its payload is retrievable end-to-end', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    // No destinations configured for this project at all — mirrors
    // ingest.test.ts's "creates the event with zero deliveries when
    // there are no destinations".
    const rawBody = Buffer.from('{"real":"ingest-path"}');

    const result = await ingestEvent(handle.db, {
      event: {
        id: fakeUlid(),
        projectId: project.id,
        sourceId: source.id,
        method: 'POST',
        headers: {},
        body: rawBody,
        bodySize: rawBody.length,
        contentType: 'application/json',
      },
      deliveries: [],
    });
    expect(result.createdDeliveries).toHaveLength(0);

    const listed = await listEventsForProject(handle.db, { projectId: project.id, limit: 10 });
    expect(listed.map((e) => e.id)).toContain(result.event.id);

    const found = await findEventForProject(handle.db, {
      eventId: result.event.id,
      projectId: project.id,
    });
    expect(found?.deliveries).toEqual([]);

    const payload = await getEventPayload(handle.db, {
      eventId: result.event.id,
      projectId: project.id,
    });
    expect(payload?.body.toString('utf8')).toBe('{"real":"ingest-path"}');
  });
});
