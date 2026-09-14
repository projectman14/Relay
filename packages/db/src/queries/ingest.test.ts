import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { RelayDbHandle } from '../client.js';
import { deliveries, destinations, events, projects, sources } from '../schema.js';
import { createIsolatedTestDb } from '../test-support.js';
import { ingestEvent, type NewDeliveryInput, type NewEventInput } from './ingest.js';

/**
 * Real-PostgreSQL tests for `ingestEvent`'s two most important guarantees
 * (docs/07-TESTING.md "Database integration tests": "ingest transaction;
 * event + delivery atomicity; dedup unique constraint"):
 *
 *  1. Atomicity — the event and every intended delivery commit together,
 *     or neither does. Never a persisted event with a partial/missing
 *     delivery graph.
 *  2. Race-safe deduplication — concurrent requests with the same
 *     (sourceId, dedupKey) cannot both create an event.
 */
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
  ({ handle, teardown } = await createIsolatedTestDb('ingest'));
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
  const [row] = await handle.db.insert(projects).values({ name: 'Test Project' }).returning();
  return row!;
}

async function insertSource(projectId: string) {
  const [row] = await handle.db
    .insert(sources)
    .values({ projectId, name: 'Test Source', provider: 'generic' })
    .returning();
  return row!;
}

async function insertDestination(projectId: string) {
  const [row] = await handle.db
    .insert(destinations)
    .values({
      projectId,
      name: 'Test Destination',
      url: 'https://example.com/webhook',
      signingSecretCiphertext: 'ciphertext',
    })
    .returning();
  return row!;
}

function baseEvent(
  overrides: Partial<NewEventInput> & { sourceId: string; projectId: string },
): NewEventInput {
  return {
    id: fakeUlid(),
    method: 'POST',
    headers: {},
    body: Buffer.from('{}'),
    bodySize: 2,
    signatureValid: null,
    dedupKey: null,
    parsed: null,
    ...overrides,
  };
}

function pendingDelivery(destinationId: string): NewDeliveryInput {
  return {
    destinationId,
    status: 'pending',
    attemptCount: 0,
    nextAttemptAt: new Date(),
    leaseExpiresAt: null,
    leaseOwner: null,
    completedAt: null,
  };
}

describe('ingestEvent atomicity', () => {
  it('creates one event and one delivery per destination', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destinationA = await insertDestination(project.id);
    const destinationB = await insertDestination(project.id);
    const destinationC = await insertDestination(project.id);

    const result = await ingestEvent(handle.db, {
      event: baseEvent({ projectId: project.id, sourceId: source.id }),
      deliveries: [destinationA, destinationB, destinationC].map((d) => pendingDelivery(d.id)),
    });

    expect(result.duplicate).toBe(false);

    const deliveryRows = await handle.db
      .select()
      .from(deliveries)
      .where(eqEventId(result.event.id));
    expect(deliveryRows).toHaveLength(3);
  });

  it('creates the event with zero deliveries when there are no destinations', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);

    const result = await ingestEvent(handle.db, {
      event: baseEvent({ projectId: project.id, sourceId: source.id }),
      deliveries: [],
    });

    expect(result.duplicate).toBe(false);
    const deliveryRows = await handle.db
      .select()
      .from(deliveries)
      .where(eqEventId(result.event.id));
    expect(deliveryRows).toHaveLength(0);

    const eventRows = await handle.db.select().from(events).where(eqId(result.event.id));
    expect(eventRows).toHaveLength(1);
  });

  it(
    'THE IMPORTANT FAILURE TEST: never persists an event when delivery creation fails — ' +
      'proves BEGIN { event; deliveries } COMMIT, not INSERT event; return 200; later create deliveries',
    async () => {
      const project = await insertProject();
      const source = await insertSource(project.id);
      const nonExistentDestinationId = '00000000-0000-0000-0000-000000000000';
      const eventInput = baseEvent({ projectId: project.id, sourceId: source.id });

      await expect(
        ingestEvent(handle.db, {
          event: eventInput,
          // References a destination that does not exist: the delivery
          // insert's FK constraint fails mid-transaction.
          deliveries: [pendingDelivery(nonExistentDestinationId)],
        }),
      ).rejects.toMatchObject({ code: '23503' }); // foreign_key_violation

      // The whole transaction — including the event insert that
      // succeeded before the delivery insert failed — must have rolled
      // back. No partial event/delivery graph.
      const eventRows = await handle.db.select().from(events).where(eqId(eventInput.id));
      expect(eventRows).toHaveLength(0);
    },
  );
});

describe('ingestEvent deduplication', () => {
  it('returns duplicate: true and does not create new deliveries for a repeated dedup key', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);

    const first = await ingestEvent(handle.db, {
      event: baseEvent({ projectId: project.id, sourceId: source.id, dedupKey: 'dedupe-1' }),
      deliveries: [pendingDelivery(destination.id)],
    });
    expect(first.duplicate).toBe(false);

    const second = await ingestEvent(handle.db, {
      event: baseEvent({ projectId: project.id, sourceId: source.id, dedupKey: 'dedupe-1' }),
      deliveries: [pendingDelivery(destination.id)],
    });
    expect(second.duplicate).toBe(true);
    expect(second.event.id).toBe(first.event.id);

    const deliveryRows = await handle.db.select().from(deliveries).where(eqEventId(first.event.id));
    expect(deliveryRows).toHaveLength(1); // not 2 — the duplicate didn't add another
  });

  it('creates separate events for different dedup keys', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);

    const a = await ingestEvent(handle.db, {
      event: baseEvent({ projectId: project.id, sourceId: source.id, dedupKey: 'key-a' }),
      deliveries: [],
    });
    const b = await ingestEvent(handle.db, {
      event: baseEvent({ projectId: project.id, sourceId: source.id, dedupKey: 'key-b' }),
      deliveries: [],
    });

    expect(a.event.id).not.toBe(b.event.id);
    expect(a.duplicate).toBe(false);
    expect(b.duplicate).toBe(false);
  });

  it('creates independent events when there is no dedup key at all', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);

    const a = await ingestEvent(handle.db, {
      event: baseEvent({ projectId: project.id, sourceId: source.id, dedupKey: null }),
      deliveries: [],
    });
    const b = await ingestEvent(handle.db, {
      event: baseEvent({ projectId: project.id, sourceId: source.id, dedupKey: null }),
      deliveries: [],
    });

    expect(a.event.id).not.toBe(b.event.id);
    expect(a.duplicate).toBe(false);
    expect(b.duplicate).toBe(false);
  });

  it('is race-safe: concurrent requests with the same dedup key produce exactly one non-duplicate', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);

    const CONCURRENCY = 8;
    const results = await Promise.all(
      Array.from({ length: CONCURRENCY }, () =>
        ingestEvent(handle.db, {
          event: baseEvent({
            projectId: project.id,
            sourceId: source.id,
            dedupKey: 'race-key',
          }),
          deliveries: [pendingDelivery(destination.id)],
        }),
      ),
    );

    const nonDuplicates = results.filter((r) => !r.duplicate);
    const duplicates = results.filter((r) => r.duplicate);
    expect(nonDuplicates).toHaveLength(1);
    expect(duplicates).toHaveLength(CONCURRENCY - 1);

    // Every result — winner and duplicates — points at the same event.
    const winnerId = nonDuplicates[0]!.event.id;
    expect(results.every((r) => r.event.id === winnerId)).toBe(true);

    const eventRows = await handle.db
      .select()
      .from(events)
      .where(and(eqSourceId(source.id), eqDedupKey('race-key')));
    expect(eventRows).toHaveLength(1);

    const deliveryRows = await handle.db.select().from(deliveries).where(eqEventId(winnerId));
    expect(deliveryRows).toHaveLength(1); // only the winner's transaction created deliveries
  });
});

function eqId(id: string) {
  return eq(events.id, id);
}
function eqSourceId(sourceId: string) {
  return eq(events.sourceId, sourceId);
}
function eqDedupKey(dedupKey: string) {
  return eq(events.dedupKey, dedupKey);
}
function eqEventId(eventId: string) {
  return eq(deliveries.eventId, eventId);
}
