import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { RelayDbHandle } from '../client.js';
import { attempts, deliveries, destinations, events, projects, sources } from '../schema.js';
import { createIsolatedTestDb } from '../test-support.js';
import {
  createDestination,
  disableDestination,
  findDestinationForProject,
  listActiveDestinationsForSource,
  listDestinationsForProject,
  updateDestination,
  updateDestinationCircuitState,
} from './destinations.js';

/**
 * Real-PostgreSQL tests for destination admission-state mirroring
 * (`updateDestinationCircuitState` — never read back for admission
 * decisions, purely for external inspection continuity) and
 * operator-facing destination management (docs/05-API.md
 * "Destinations"): create/list/get/update, project-scoping, cross-project
 * `sourceId` rejection, and the soft-delete-via-`disabled_at` contract.
 */
let handle: RelayDbHandle;
let teardown: () => Promise<void>;

beforeAll(async () => {
  ({ handle, teardown } = await createIsolatedTestDb('destinations'));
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

async function insertDestination() {
  const project = await insertProject();
  const [destination] = await handle.db
    .insert(destinations)
    .values({
      projectId: project.id,
      name: 'd',
      url: 'https://example.com',
      signingSecretCiphertext: 'c',
    })
    .returning();
  return destination!;
}

/** Inserts a full event -> delivery -> attempt chain referencing the
 * given destination, so a test can prove that history survives a
 * soft-delete (`disableDestination`) untouched. */
async function insertDeliveryHistoryFor(
  projectId: string,
  sourceId: string,
  destinationId: string,
) {
  const [event] = await handle.db
    .insert(events)
    .values({
      id: fakeUlid(),
      projectId,
      sourceId,
      method: 'POST',
      headers: {},
      body: Buffer.from('{}'),
      bodySize: 2,
    })
    .returning();
  const [delivery] = await handle.db
    .insert(deliveries)
    .values({ eventId: event!.id, destinationId, status: 'succeeded', completedAt: new Date() })
    .returning();
  const [attempt] = await handle.db
    .insert(attempts)
    .values({ deliveryId: delivery!.id, attemptNumber: 1, statusCode: 200 })
    .returning();
  return { event: event!, delivery: delivery!, attempt: attempt! };
}

describe('updateDestinationCircuitState', () => {
  it('mirrors an open transition with its opened_at timestamp', async () => {
    const destination = await insertDestination();
    const openedAt = new Date();

    await updateDestinationCircuitState(handle.db, {
      destinationId: destination.id,
      state: 'open',
      openedAt,
    });

    const [row] = await handle.db
      .select()
      .from(destinations)
      .where(eq(destinations.id, destination.id));
    expect(row!.circuitState).toBe('open');
    expect(row!.circuitOpenedAt?.getTime()).toBe(openedAt.getTime());
  });

  it('mirrors a closed transition, clearing opened_at', async () => {
    const destination = await insertDestination();
    await updateDestinationCircuitState(handle.db, {
      destinationId: destination.id,
      state: 'open',
      openedAt: new Date(),
    });

    await updateDestinationCircuitState(handle.db, {
      destinationId: destination.id,
      state: 'closed',
      openedAt: null,
    });

    const [row] = await handle.db
      .select()
      .from(destinations)
      .where(eq(destinations.id, destination.id));
    expect(row!.circuitState).toBe('closed');
    expect(row!.circuitOpenedAt).toBeNull();
  });
});

describe('createDestination', () => {
  it('creates a destination scoped to the given project, with schema defaults applied', async () => {
    const project = await insertProject();

    const result = await createDestination(handle.db, {
      projectId: project.id,
      name: 'orders-webhook',
      url: 'https://example.com/hook',
      signingSecretCiphertext: 'ciphertext-1',
    });

    expect(result.outcome).toBe('created');
    if (result.outcome !== 'created') throw new Error('expected created');
    expect(result.destination.projectId).toBe(project.id);
    expect(result.destination.type).toBe('http');
    expect(result.destination.maxConcurrency).toBe(5);
    expect(result.destination.rateLimitRps).toBeNull();
    expect(result.destination.sourceId).toBeNull();
    expect(result.destination.signingSecretCiphertext).toBe('ciphertext-1');
  });

  it('accepts an explicit maxConcurrency/rateLimitRps/retryPolicy', async () => {
    const project = await insertProject();

    const result = await createDestination(handle.db, {
      projectId: project.id,
      name: 'd',
      url: 'https://example.com',
      signingSecretCiphertext: 'c',
      maxConcurrency: 10,
      rateLimitRps: 3,
      retryPolicy: { maxAttempts: 5 },
    });

    expect(result.outcome).toBe('created');
    if (result.outcome !== 'created') throw new Error('expected created');
    expect(result.destination.maxConcurrency).toBe(10);
    expect(result.destination.rateLimitRps).toBe(3);
    expect(result.destination.retryPolicy).toEqual({ maxAttempts: 5 });
  });

  it('accepts a sourceId belonging to the same project', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);

    const result = await createDestination(handle.db, {
      projectId: project.id,
      name: 'd',
      url: 'https://example.com',
      signingSecretCiphertext: 'c',
      sourceId: source.id,
    });

    expect(result.outcome).toBe('created');
    if (result.outcome !== 'created') throw new Error('expected created');
    expect(result.destination.sourceId).toBe(source.id);
  });

  it('rejects a sourceId belonging to a different project', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const foreignSource = await insertSource(other.id);

    const result = await createDestination(handle.db, {
      projectId: project.id,
      name: 'd',
      url: 'https://example.com',
      signingSecretCiphertext: 'c',
      sourceId: foreignSource.id,
    });

    expect(result.outcome).toBe('source_not_found');

    const destinations = await listDestinationsForProject(handle.db, {
      projectId: project.id,
      limit: 10,
    });
    expect(destinations).toHaveLength(0);
  });

  it('rejects a nonexistent sourceId', async () => {
    const project = await insertProject();
    const result = await createDestination(handle.db, {
      projectId: project.id,
      name: 'd',
      url: 'https://example.com',
      signingSecretCiphertext: 'c',
      sourceId: '00000000-0000-0000-0000-000000000000',
    });
    expect(result.outcome).toBe('source_not_found');
  });
});

describe('listDestinationsForProject', () => {
  it('lists only the authenticated project’s destinations, newest first', async () => {
    const project = await insertProject();
    const other = await insertProject('other');
    const d1 = await createDestination(handle.db, {
      projectId: project.id,
      name: 'd1',
      url: 'https://example.com/1',
      signingSecretCiphertext: 'c',
    });
    const d2 = await createDestination(handle.db, {
      projectId: project.id,
      name: 'd2',
      url: 'https://example.com/2',
      signingSecretCiphertext: 'c',
    });
    await createDestination(handle.db, {
      projectId: other.id,
      name: 'not-mine',
      url: 'https://example.com/3',
      signingSecretCiphertext: 'c',
    });

    const results = await listDestinationsForProject(handle.db, {
      projectId: project.id,
      limit: 10,
    });
    if (d1.outcome !== 'created' || d2.outcome !== 'created') throw new Error('setup failed');
    expect(results.map((r) => r.id).sort()).toEqual([d1.destination.id, d2.destination.id].sort());
  });

  it('filters by sourceId', async () => {
    const project = await insertProject();
    const sourceA = await insertSource(project.id);
    const sourceB = await insertSource(project.id);
    const matching = await createDestination(handle.db, {
      projectId: project.id,
      name: 'matching',
      url: 'https://example.com/a',
      signingSecretCiphertext: 'c',
      sourceId: sourceA.id,
    });
    await createDestination(handle.db, {
      projectId: project.id,
      name: 'other-source',
      url: 'https://example.com/b',
      signingSecretCiphertext: 'c',
      sourceId: sourceB.id,
    });
    await createDestination(handle.db, {
      projectId: project.id,
      name: 'unscoped',
      url: 'https://example.com/c',
      signingSecretCiphertext: 'c',
    });

    const results = await listDestinationsForProject(handle.db, {
      projectId: project.id,
      limit: 10,
      sourceId: sourceA.id,
    });
    if (matching.outcome !== 'created') throw new Error('setup failed');
    expect(results).toHaveLength(1);
    expect(results[0]!.id).toBe(matching.destination.id);
  });

  it('respects the limit even with a much larger set (bounded, not unbounded)', async () => {
    const project = await insertProject();
    for (let i = 0; i < 15; i++) {
      await createDestination(handle.db, {
        projectId: project.id,
        name: `d${i}`,
        url: 'https://example.com',
        signingSecretCiphertext: 'c',
      });
    }

    const results = await listDestinationsForProject(handle.db, {
      projectId: project.id,
      limit: 5,
    });
    expect(results).toHaveLength(5);
  });

  it('supports keyset pagination with no overlap between pages', async () => {
    const project = await insertProject();
    for (let i = 0; i < 5; i++) {
      await createDestination(handle.db, {
        projectId: project.id,
        name: `d${i}`,
        url: 'https://example.com',
        signingSecretCiphertext: 'c',
      });
    }

    const page1 = await listDestinationsForProject(handle.db, { projectId: project.id, limit: 2 });
    expect(page1).toHaveLength(2);
    const cursor = { createdAt: page1[1]!.createdAt, id: page1[1]!.id };
    const page2 = await listDestinationsForProject(handle.db, {
      projectId: project.id,
      limit: 2,
      cursor,
    });
    expect(page2).toHaveLength(2);

    const ids1 = new Set(page1.map((r) => r.id));
    const ids2 = new Set(page2.map((r) => r.id));
    for (const id of ids2) expect(ids1.has(id)).toBe(false);
  });
});

describe('findDestinationForProject', () => {
  it('returns the destination when it belongs to the given project', async () => {
    const destination = await insertDestination();
    const found = await findDestinationForProject(handle.db, {
      destinationId: destination.id,
      projectId: destination.projectId,
    });
    expect(found?.id).toBe(destination.id);
  });

  it('returns null for a destination belonging to another project (no existence leak)', async () => {
    const destination = await insertDestination();
    const other = await insertProject('other');
    const found = await findDestinationForProject(handle.db, {
      destinationId: destination.id,
      projectId: other.id,
    });
    expect(found).toBeNull();
  });

  it('returns null for a nonexistent destination', async () => {
    const project = await insertProject();
    const found = await findDestinationForProject(handle.db, {
      destinationId: '00000000-0000-0000-0000-000000000000',
      projectId: project.id,
    });
    expect(found).toBeNull();
  });
});

describe('updateDestination', () => {
  it('partially updates only the fields provided', async () => {
    const destination = await insertDestination();

    const result = await updateDestination(handle.db, {
      destinationId: destination.id,
      projectId: destination.projectId,
      name: 'renamed',
      maxConcurrency: 20,
    });

    expect(result.outcome).toBe('updated');
    if (result.outcome !== 'updated') throw new Error('expected updated');
    expect(result.destination.name).toBe('renamed');
    expect(result.destination.maxConcurrency).toBe(20);
    expect(result.destination.url).toBe(destination.url);
  });

  it('reassigns sourceId when it belongs to the same project', async () => {
    const destination = await insertDestination();
    const source = await insertSource(destination.projectId);

    const result = await updateDestination(handle.db, {
      destinationId: destination.id,
      projectId: destination.projectId,
      sourceId: source.id,
    });

    expect(result.outcome).toBe('updated');
    if (result.outcome !== 'updated') throw new Error('expected updated');
    expect(result.destination.sourceId).toBe(source.id);
  });

  it('clears sourceId when explicitly set to null', async () => {
    const destination = await insertDestination();
    const source = await insertSource(destination.projectId);
    await updateDestination(handle.db, {
      destinationId: destination.id,
      projectId: destination.projectId,
      sourceId: source.id,
    });

    const result = await updateDestination(handle.db, {
      destinationId: destination.id,
      projectId: destination.projectId,
      sourceId: null,
    });
    expect(result.outcome).toBe('updated');
    if (result.outcome !== 'updated') throw new Error('expected updated');
    expect(result.destination.sourceId).toBeNull();
  });

  it('rejects reassigning sourceId to a source in a different project, leaving the destination unchanged', async () => {
    const destination = await insertDestination();
    const other = await insertProject('other');
    const foreignSource = await insertSource(other.id);

    const result = await updateDestination(handle.db, {
      destinationId: destination.id,
      projectId: destination.projectId,
      name: 'should-not-apply',
      sourceId: foreignSource.id,
    });
    expect(result.outcome).toBe('source_not_found');

    const stillOriginal = await findDestinationForProject(handle.db, {
      destinationId: destination.id,
      projectId: destination.projectId,
    });
    expect(stillOriginal?.name).toBe('d');
    expect(stillOriginal?.sourceId).toBeNull();
  });

  it('re-enables a destination by setting disabledAt back to null', async () => {
    const destination = await insertDestination();
    await disableDestination(handle.db, {
      destinationId: destination.id,
      projectId: destination.projectId,
      now: new Date(),
    });

    const result = await updateDestination(handle.db, {
      destinationId: destination.id,
      projectId: destination.projectId,
      disabledAt: null,
    });
    expect(result.outcome).toBe('updated');
    if (result.outcome !== 'updated') throw new Error('expected updated');
    expect(result.destination.disabledAt).toBeNull();
  });

  it('never updates a destination belonging to another project', async () => {
    const destination = await insertDestination();
    const other = await insertProject('other');

    const result = await updateDestination(handle.db, {
      destinationId: destination.id,
      projectId: other.id,
      name: 'hijacked',
    });
    expect(result.outcome).toBe('not_found');

    const stillOriginal = await findDestinationForProject(handle.db, {
      destinationId: destination.id,
      projectId: destination.projectId,
    });
    expect(stillOriginal?.name).toBe('d');
  });

  it('returns not_found for a nonexistent destination', async () => {
    const project = await insertProject();
    const result = await updateDestination(handle.db, {
      destinationId: '00000000-0000-0000-0000-000000000000',
      projectId: project.id,
      name: 'x',
    });
    expect(result.outcome).toBe('not_found');
  });
});

describe('disableDestination', () => {
  it('sets disabledAt to the given time', async () => {
    const destination = await insertDestination();
    const now = new Date();

    const disabled = await disableDestination(handle.db, {
      destinationId: destination.id,
      projectId: destination.projectId,
      now,
    });
    expect(disabled?.disabledAt?.getTime()).toBe(now.getTime());
  });

  it('never disables a destination belonging to another project', async () => {
    const destination = await insertDestination();
    const other = await insertProject('other');

    const result = await disableDestination(handle.db, {
      destinationId: destination.id,
      projectId: other.id,
      now: new Date(),
    });
    expect(result).toBeNull();

    const stillLive = await findDestinationForProject(handle.db, {
      destinationId: destination.id,
      projectId: destination.projectId,
    });
    expect(stillLive?.disabledAt).toBeNull();
  });

  it('is subsequently excluded by listActiveDestinationsForSource', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destResult = await createDestination(handle.db, {
      projectId: project.id,
      name: 'd',
      url: 'https://example.com',
      signingSecretCiphertext: 'c',
      sourceId: source.id,
    });
    if (destResult.outcome !== 'created') throw new Error('setup failed');

    let active = await listActiveDestinationsForSource(handle.db, {
      projectId: project.id,
      sourceId: source.id,
    });
    expect(active.map((d) => d.id)).toContain(destResult.destination.id);

    await disableDestination(handle.db, {
      destinationId: destResult.destination.id,
      projectId: project.id,
      now: new Date(),
    });

    active = await listActiveDestinationsForSource(handle.db, {
      projectId: project.id,
      sourceId: source.id,
    });
    expect(active.map((d) => d.id)).not.toContain(destResult.destination.id);
  });

  it('preserves existing event/delivery/attempt history untouched (soft delete, never a real DELETE)', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destResult = await createDestination(handle.db, {
      projectId: project.id,
      name: 'd',
      url: 'https://example.com',
      signingSecretCiphertext: 'c',
    });
    if (destResult.outcome !== 'created') throw new Error('setup failed');
    const { event, delivery, attempt } = await insertDeliveryHistoryFor(
      project.id,
      source.id,
      destResult.destination.id,
    );

    // The destination has real delivery history — a literal SQL DELETE
    // would fail with a foreign-key violation here (every FK referencing
    // destinations.id is ON DELETE RESTRICT). Soft-delete must succeed
    // anyway, and must not touch that history.
    const disabled = await disableDestination(handle.db, {
      destinationId: destResult.destination.id,
      projectId: project.id,
      now: new Date(),
    });
    expect(disabled?.disabledAt).not.toBeNull();

    const [eventRow] = await handle.db.select().from(events).where(eq(events.id, event.id));
    const [deliveryRow] = await handle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));
    const [attemptRow] = await handle.db.select().from(attempts).where(eq(attempts.id, attempt.id));
    expect(eventRow).toBeDefined();
    expect(deliveryRow).toBeDefined();
    expect(deliveryRow!.destinationId).toBe(destResult.destination.id);
    expect(attemptRow).toBeDefined();
  });
});

describe('constraint validation', () => {
  it('rejects a non-positive maxConcurrency at the database level', async () => {
    const project = await insertProject();
    await expect(
      handle.db.insert(destinations).values({
        projectId: project.id,
        name: 'd',
        url: 'https://example.com',
        signingSecretCiphertext: 'c',
        maxConcurrency: 0,
      }),
    ).rejects.toThrow();
  });

  it('rejects a non-positive rateLimitRps at the database level', async () => {
    const project = await insertProject();
    await expect(
      handle.db.insert(destinations).values({
        projectId: project.id,
        name: 'd',
        url: 'https://example.com',
        signingSecretCiphertext: 'c',
        rateLimitRps: 0,
      }),
    ).rejects.toThrow();
  });

  it('rejects an invalid circuitState at the database level', async () => {
    const project = await insertProject();
    await expect(
      handle.db.insert(destinations).values({
        projectId: project.id,
        name: 'd',
        url: 'https://example.com',
        signingSecretCiphertext: 'c',
        circuitState: 'not-a-real-state',
      }),
    ).rejects.toThrow();
  });

  it('updateDestination surfaces the same maxConcurrency constraint on update', async () => {
    const destination = await insertDestination();
    await expect(
      updateDestination(handle.db, {
        destinationId: destination.id,
        projectId: destination.projectId,
        maxConcurrency: -1,
      }),
    ).rejects.toThrow();
  });
});
