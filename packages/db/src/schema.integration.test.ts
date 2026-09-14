import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, createDb, type RelayDbHandle } from './client.js';
import { attempts, deliveries, destinations, events, projects, sources } from './schema.js';

/**
 * Real-PostgreSQL integration tests for the schema/migrations foundation
 * (docs/07-TESTING.md "Database integration tests"). Requires DATABASE_URL
 * to point at a reachable, disposable PostgreSQL instance — e.g. via
 * `docker compose up -d` locally (see docs/12-DEVELOPMENT.md) or the CI
 * Postgres service.
 *
 * Each test run drops and recreates the `public` schema, then applies the
 * real migrations from `./migrations` — this both proves "migration
 * applies to a clean database" and gives every run a clean starting point.
 */
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5432/relay';

/** Not a real ULID algorithm — just a valid-shaped 26-char test fixture ID. */
function fakeUlid(): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const bytes = randomBytes(26);
  let out = '';
  for (let i = 0; i < 26; i++) {
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return out;
}

let handle: RelayDbHandle;

beforeAll(async () => {
  handle = createDb({ url: DATABASE_URL });
  // Also drop the `drizzle` schema — that's where the migrator's own
  // tracking table (`__drizzle_migrations`) lives. Without this, the
  // migrator sees migrations already recorded as applied and skips
  // re-running them even though `public` was just wiped.
  await handle.pool.query(
    'DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;',
  );
  await migrate(handle.db, { migrationsFolder: './migrations' });
}, 30_000);

afterAll(async () => {
  await closeDb(handle);
});

beforeEach(async () => {
  // Schema stays; rows reset between tests. RESTART IDENTITY is irrelevant
  // (no serial columns) but harmless; CASCADE covers FK ordering.
  await handle.pool.query(
    'TRUNCATE TABLE attempts, deliveries, events, destinations, sources, projects CASCADE;',
  );
});

async function insertProject(name = 'Test Project') {
  const [row] = await handle.db.insert(projects).values({ name }).returning();
  if (!row) throw new Error('insert failed');
  return row;
}

async function insertSource(
  projectId: string,
  overrides: Partial<typeof sources.$inferInsert> = {},
) {
  const [row] = await handle.db
    .insert(sources)
    .values({
      projectId,
      name: 'Test Source',
      provider: 'generic',
      signingSecretCiphertext: 'ciphertext',
      ...overrides,
    })
    .returning();
  if (!row) throw new Error('insert failed');
  return row;
}

async function insertDestination(
  projectId: string,
  overrides: Partial<typeof destinations.$inferInsert> = {},
) {
  const [row] = await handle.db
    .insert(destinations)
    .values({
      projectId,
      name: 'Test Destination',
      url: 'https://example.com/webhook',
      signingSecretCiphertext: 'ciphertext',
      ...overrides,
    })
    .returning();
  if (!row) throw new Error('insert failed');
  return row;
}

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
      headers: {},
      body: Buffer.from('{}'),
      bodySize: 2,
      signatureValid: true,
      ...overrides,
    })
    .returning();
  if (!row) throw new Error('insert failed');
  return row;
}

async function insertDelivery(
  eventId: string,
  destinationId: string,
  overrides: Partial<typeof deliveries.$inferInsert> = {},
) {
  const [row] = await handle.db
    .insert(deliveries)
    .values({
      eventId,
      destinationId,
      status: 'pending',
      nextAttemptAt: new Date(),
      ...overrides,
    })
    .returning();
  if (!row) throw new Error('insert failed');
  return row;
}

describe('migrations', () => {
  it('apply successfully to a clean database', () => {
    // If beforeAll's migrate() had failed, no test in this file would run.
    // This assertion documents that expectation explicitly.
    expect(true).toBe(true);
  });

  it('create all required tables', async () => {
    const result = await handle.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' ORDER BY table_name`,
    );
    const tableNames = result.rows.map((r) => r.table_name);
    expect(tableNames).toEqual([
      'attempts',
      'deliveries',
      'destinations',
      'events',
      'projects',
      'sources',
    ]);
  });

  it('create the documented indexes', async () => {
    const result = await handle.pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`,
    );
    const indexNames = new Set(result.rows.map((r) => r.indexname));

    expect(indexNames.has('events_project_received_at_idx')).toBe(true);
    expect(indexNames.has('events_source_dedup_key_unique')).toBe(true);
    expect(indexNames.has('deliveries_pending_schedulable_idx')).toBe(true);
    expect(indexNames.has('deliveries_destination_created_at_idx')).toBe(true);
    expect(indexNames.has('attempts_delivery_attempt_number_unique')).toBe(true);
  });
});

describe('foreign key relationships', () => {
  it('allows a source that references an existing project', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    expect(source.projectId).toBe(project.id);
  });

  it('rejects a source referencing a non-existent project', async () => {
    await expect(insertSource('00000000-0000-0000-0000-000000000000')).rejects.toMatchObject({
      code: '23503', // foreign_key_violation
    });
  });

  it('rejects an attempt referencing a non-existent delivery', async () => {
    await expect(
      handle.db.insert(attempts).values({
        deliveryId: '00000000-0000-0000-0000-000000000000',
        attemptNumber: 1,
      }),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('allows an attempt that references an existing delivery', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id);

    const [attempt] = await handle.db
      .insert(attempts)
      .values({ deliveryId: delivery.id, attemptNumber: 1, statusCode: 200 })
      .returning();

    expect(attempt?.deliveryId).toBe(delivery.id);
  });

  it('destinations may optionally scope to a source without requiring one', async () => {
    const project = await insertProject();
    const withoutSource = await insertDestination(project.id);
    expect(withoutSource.sourceId).toBeNull();

    const source = await insertSource(project.id);
    const withSource = await insertDestination(project.id, { sourceId: source.id });
    expect(withSource.sourceId).toBe(source.id);
  });
});

describe('deduplication', () => {
  it('rejects a second event with the same source + dedup_key', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);

    await insertEvent(project.id, source.id, { dedupKey: 'dedupe-1' });

    await expect(
      insertEvent(project.id, source.id, { dedupKey: 'dedupe-1' }),
    ).rejects.toMatchObject({
      code: '23505', // unique_violation
    });
  });

  it('allows the same dedup_key across different sources', async () => {
    const project = await insertProject();
    const sourceA = await insertSource(project.id);
    const sourceB = await insertSource(project.id);

    await insertEvent(project.id, sourceA.id, { dedupKey: 'shared-key' });
    const second = await insertEvent(project.id, sourceB.id, { dedupKey: 'shared-key' });

    expect(second.dedupKey).toBe('shared-key');
  });

  it('allows repeated null dedup keys for the same source', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);

    const first = await insertEvent(project.id, source.id, { dedupKey: null });
    const second = await insertEvent(project.id, source.id, { dedupKey: null });

    expect(first.id).not.toBe(second.id);
  });
});

describe('database constraints', () => {
  it('rejects an event with a null body', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);

    await expect(
      handle.db.insert(events).values({
        id: fakeUlid(),
        projectId: project.id,
        sourceId: source.id,
        method: 'POST',
        headers: {},
        // Deliberately violating NOT NULL for this test; cast bypasses the
        // compile-time type since the point is to exercise the runtime
        // database constraint.
        body: null as unknown as Buffer,
        bodySize: 0,
        signatureValid: true,
      }),
    ).rejects.toMatchObject({ code: '23502' }); // not_null_violation
  });

  it('rejects a negative attempt_count on deliveries', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    await expect(
      insertDelivery(event.id, destination.id, { attemptCount: -1 }),
    ).rejects.toMatchObject({ code: '23514' }); // check_violation
  });

  it('rejects an attempt_number below 1', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id);

    await expect(
      handle.db.insert(attempts).values({ deliveryId: delivery.id, attemptNumber: 0 }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects two attempts with the same delivery_id + attempt_number', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id);

    await handle.db.insert(attempts).values({ deliveryId: delivery.id, attemptNumber: 1 });
    await expect(
      handle.db.insert(attempts).values({ deliveryId: delivery.id, attemptNumber: 1 }),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('requires completed_at on a succeeded delivery', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    await expect(
      insertDelivery(event.id, destination.id, {
        status: 'succeeded',
        nextAttemptAt: null,
        completedAt: null,
      }),
    ).rejects.toMatchObject({ code: '23514' });

    const ok = await insertDelivery(event.id, destination.id, {
      status: 'succeeded',
      nextAttemptAt: null,
      completedAt: new Date(),
    });
    expect(ok.status).toBe('succeeded');
  });

  it('requires next_attempt_at on a pending delivery', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    await expect(
      insertDelivery(event.id, destination.id, { status: 'pending', nextAttemptAt: null }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('requires lease_owner and lease_expires_at on an in_flight delivery', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    await expect(
      insertDelivery(event.id, destination.id, {
        status: 'in_flight',
        nextAttemptAt: null,
        leaseOwner: null,
        leaseExpiresAt: null,
      }),
    ).rejects.toMatchObject({ code: '23514' });

    const ok = await insertDelivery(event.id, destination.id, {
      status: 'in_flight',
      nextAttemptAt: null,
      leaseOwner: 'worker-1',
      leaseExpiresAt: new Date(Date.now() + 30_000),
    });
    expect(ok.leaseOwner).toBe('worker-1');
  });

  it('rejects an unrecognized delivery status', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    await expect(
      insertDelivery(event.id, destination.id, {
        status: 'not_a_real_status',
        nextAttemptAt: null,
      }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects a response_body over the 64 KiB bound on attempts', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);
    const delivery = await insertDelivery(event.id, destination.id);

    await expect(
      handle.db.insert(attempts).values({
        deliveryId: delivery.id,
        attemptNumber: 1,
        responseBody: Buffer.alloc(65537, 'x'),
      }),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('replay lineage (ADR-007)', () => {
  it('links a replay delivery to its original via replayed_from', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    const original = await insertDelivery(event.id, destination.id, {
      status: 'succeeded',
      nextAttemptAt: null,
      completedAt: new Date(),
    });

    const replay = await insertDelivery(event.id, destination.id, {
      replayedFrom: original.id,
    });

    expect(replay.replayedFrom).toBe(original.id);
    expect(replay.id).not.toBe(original.id);
  });

  it('rejects replayed_from pointing at a non-existent delivery', async () => {
    const project = await insertProject();
    const source = await insertSource(project.id);
    const destination = await insertDestination(project.id);
    const event = await insertEvent(project.id, source.id);

    await expect(
      insertDelivery(event.id, destination.id, {
        replayedFrom: '00000000-0000-0000-0000-000000000000',
      }),
    ).rejects.toMatchObject({ code: '23503' });
  });
});
