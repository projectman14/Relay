import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { RelayDbHandle } from '../client.js';
import { attempts, deliveries, destinations, events, projects, sources } from '../schema.js';
import { createIsolatedTestDb } from '../test-support.js';
import { loadDeliveryExecutionContext, recordAttemptOutcome } from './execution.js';

/**
 * Real-PostgreSQL tests for the outbound delivery execution commit path:
 * loading execution context, and the atomic attempt+outcome transaction
 * (docs/04-DELIVERY-ENGINE.md "Attempt lifecycle" and the task's
 * "atomic delivery outcome" / "lease ownership during execution"
 * requirements).
 */
let handle: RelayDbHandle;
let teardown: () => Promise<void>;

beforeAll(async () => {
  ({ handle, teardown } = await createIsolatedTestDb('execution'));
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
      headers: { 'x-test': 'abc' },
      body: Buffer.from('{}'),
      bodySize: 2,
      contentType: 'application/json',
      signatureValid: null,
    })
    .returning();
  return row!;
}
async function insertClaimedDelivery(overrides: Partial<typeof deliveries.$inferInsert> = {}) {
  const project = await insertProject();
  const source = await insertSource(project.id);
  const destination = await insertDestination(project.id);
  const event = await insertEvent(project.id, source.id);
  const [row] = await handle.db
    .insert(deliveries)
    .values({
      eventId: event.id,
      destinationId: destination.id,
      status: 'in_flight',
      attemptCount: 0,
      leaseOwner: 'worker-a',
      leaseExpiresAt: new Date(Date.now() + 30_000),
      ...overrides,
    })
    .returning();
  return { delivery: row!, event, destination, project, source };
}

describe('loadDeliveryExecutionContext', () => {
  it('loads the delivery, event, and destination together', async () => {
    const { delivery, event, destination } = await insertClaimedDelivery();

    const context = await loadDeliveryExecutionContext(handle.db, delivery.id);

    expect(context).not.toBeNull();
    expect(context!.delivery.id).toBe(delivery.id);
    expect(context!.event.id).toBe(event.id);
    expect(context!.event.headers).toEqual({ 'x-test': 'abc' });
    expect(context!.destination.id).toBe(destination.id);
    expect(context!.destination.url).toBe('https://example.com');
  });

  it('returns null for a nonexistent delivery id', async () => {
    const context = await loadDeliveryExecutionContext(
      handle.db,
      '00000000-0000-0000-0000-000000000000',
    );
    expect(context).toBeNull();
  });
});

describe('recordAttemptOutcome', () => {
  it('commits the attempt and the delivery outcome together on success', async () => {
    const { delivery } = await insertClaimedDelivery({ attemptCount: 0 });
    const now = new Date();

    const result = await recordAttemptOutcome(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      attemptNumber: 1,
      attemptStartedAt: now,
      durationMs: 42,
      statusCode: 200,
      responseHeaders: { 'content-type': 'text/plain' },
      responseBody: Buffer.from('ok'),
      responseBodyTruncated: false,
      error: null,
      newStatus: 'succeeded',
      newAttemptCount: 1,
      newNextAttemptAt: null,
      newCompletedAt: now,
    });

    expect(result.ownershipRetained).toBe(true);

    const [attemptRow] = await handle.db
      .select()
      .from(attempts)
      .where(eq(attempts.id, result.attemptId));
    expect(attemptRow!.deliveryId).toBe(delivery.id);
    expect(attemptRow!.attemptNumber).toBe(1);
    expect(attemptRow!.statusCode).toBe(200);
    expect(attemptRow!.responseBody?.toString()).toBe('ok');

    const [deliveryRow] = await handle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));
    expect(deliveryRow!.status).toBe('succeeded');
    expect(deliveryRow!.attemptCount).toBe(1);
    expect(deliveryRow!.leaseOwner).toBeNull();
    expect(deliveryRow!.leaseExpiresAt).toBeNull();
    expect(deliveryRow!.completedAt).not.toBeNull();
  });

  it('commits a retryable-failure outcome back to pending with lease cleared', async () => {
    const { delivery } = await insertClaimedDelivery({ attemptCount: 1 });
    const nextAttemptAt = new Date(Date.now() + 60_000);

    const result = await recordAttemptOutcome(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      attemptNumber: 2,
      attemptStartedAt: new Date(),
      durationMs: 10,
      statusCode: 503,
      responseHeaders: null,
      responseBody: null,
      responseBodyTruncated: false,
      error: null,
      newStatus: 'pending',
      newAttemptCount: 2,
      newNextAttemptAt: nextAttemptAt,
      newCompletedAt: null,
    });

    expect(result.ownershipRetained).toBe(true);

    const [deliveryRow] = await handle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));
    expect(deliveryRow!.status).toBe('pending');
    expect(deliveryRow!.attemptCount).toBe(2);
    expect(deliveryRow!.nextAttemptAt?.getTime()).toBe(nextAttemptAt.getTime());
    expect(deliveryRow!.leaseOwner).toBeNull();
  });

  it('records the attempt but leaves the delivery untouched when the lease is no longer owned', async () => {
    const { delivery } = await insertClaimedDelivery({
      attemptCount: 0,
      leaseOwner: 'worker-b', // a different worker now owns it
    });

    const result = await recordAttemptOutcome(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a', // the stale worker attempting to commit
      attemptNumber: 1,
      attemptStartedAt: new Date(),
      durationMs: 5,
      statusCode: 200,
      responseHeaders: null,
      responseBody: null,
      responseBodyTruncated: false,
      error: null,
      newStatus: 'succeeded',
      newAttemptCount: 1,
      newNextAttemptAt: null,
      newCompletedAt: new Date(),
    });

    expect(result.ownershipRetained).toBe(false);

    const [attemptRow] = await handle.db
      .select()
      .from(attempts)
      .where(eq(attempts.id, result.attemptId));
    expect(attemptRow).toBeDefined(); // the real HTTP outcome is still recorded

    const [deliveryRow] = await handle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));
    expect(deliveryRow!.status).toBe('in_flight'); // untouched — still worker-b's
    expect(deliveryRow!.leaseOwner).toBe('worker-b');
    expect(deliveryRow!.attemptCount).toBe(0); // never overwritten to 1
  });

  it('does not overwrite the delivery when the lease was recovered to pending by the reaper', async () => {
    const { delivery } = await insertClaimedDelivery({ attemptCount: 0 });
    // Simulate the reaper's recovery: in_flight -> pending, lease cleared.
    await handle.db
      .update(deliveries)
      .set({ status: 'pending', nextAttemptAt: new Date(), leaseOwner: null, leaseExpiresAt: null })
      .where(eq(deliveries.id, delivery.id));

    const result = await recordAttemptOutcome(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a', // the worker whose lease was recovered
      attemptNumber: 1,
      attemptStartedAt: new Date(),
      durationMs: 5,
      statusCode: 200,
      responseHeaders: null,
      responseBody: null,
      responseBodyTruncated: false,
      error: null,
      newStatus: 'succeeded',
      newAttemptCount: 1,
      newNextAttemptAt: null,
      newCompletedAt: new Date(),
    });

    expect(result.ownershipRetained).toBe(false);

    const [deliveryRow] = await handle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));
    expect(deliveryRow!.status).toBe('pending'); // never flipped to succeeded
  });

  it('rejects a stale commit racing an attempt-number already taken by the current owner', async () => {
    const { delivery } = await insertClaimedDelivery({ attemptCount: 0 });

    // The current owner (worker-b, after reclaiming) commits attempt 1 first.
    await handle.db
      .update(deliveries)
      .set({ leaseOwner: 'worker-b' })
      .where(eq(deliveries.id, delivery.id));
    const winner = await recordAttemptOutcome(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-b',
      attemptNumber: 1,
      attemptStartedAt: new Date(),
      durationMs: 5,
      statusCode: 500,
      responseHeaders: null,
      responseBody: null,
      responseBodyTruncated: false,
      error: null,
      newStatus: 'pending',
      newAttemptCount: 1,
      newNextAttemptAt: new Date(Date.now() + 5000),
      newCompletedAt: null,
    });
    expect(winner.ownershipRetained).toBe(true);

    // The stale worker-a, unaware, tries to commit the same attempt number.
    await expect(
      recordAttemptOutcome(handle.db, {
        deliveryId: delivery.id,
        workerId: 'worker-a',
        attemptNumber: 1,
        attemptStartedAt: new Date(),
        durationMs: 5,
        statusCode: 200,
        responseHeaders: null,
        responseBody: null,
        responseBodyTruncated: false,
        error: null,
        newStatus: 'succeeded',
        newAttemptCount: 1,
        newNextAttemptAt: null,
        newCompletedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: '23505' });

    // The stale transaction rolled back entirely — winner's state stands.
    const [deliveryRow] = await handle.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));
    expect(deliveryRow!.status).toBe('pending');
    expect(deliveryRow!.attemptCount).toBe(1);

    const attemptRows = await handle.db
      .select()
      .from(attempts)
      .where(eq(attempts.deliveryId, delivery.id));
    expect(attemptRows).toHaveLength(1); // only the winner's row exists
  });

  it('attempt numbering is deterministic across successive attempts', async () => {
    const { delivery } = await insertClaimedDelivery({ attemptCount: 2 });

    const result = await recordAttemptOutcome(handle.db, {
      deliveryId: delivery.id,
      workerId: 'worker-a',
      attemptNumber: 3,
      attemptStartedAt: new Date(),
      durationMs: 5,
      statusCode: 500,
      responseHeaders: null,
      responseBody: null,
      responseBodyTruncated: false,
      error: null,
      newStatus: 'pending',
      newAttemptCount: 3,
      newNextAttemptAt: new Date(Date.now() + 1000),
      newCompletedAt: null,
    });

    const [attemptRow] = await handle.db
      .select()
      .from(attempts)
      .where(eq(attempts.id, result.attemptId));
    expect(attemptRow!.attemptNumber).toBe(3);
  });
});
