import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { RelayDbHandle } from '../client.js';
import { destinations, projects } from '../schema.js';
import { createIsolatedTestDb } from '../test-support.js';
import { updateDestinationCircuitState } from './destinations.js';

/**
 * Real-PostgreSQL tests for the best-effort circuit-state mirror (see
 * `updateDestinationCircuitState`'s doc comment — never read back for
 * admission decisions, purely for external inspection continuity).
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
  await handle.pool.query('TRUNCATE TABLE destinations, projects CASCADE;');
});

async function insertDestination() {
  const [project] = await handle.db.insert(projects).values({ name: 'p' }).returning();
  const [destination] = await handle.db
    .insert(destinations)
    .values({
      projectId: project!.id,
      name: 'd',
      url: 'https://example.com',
      signingSecretCiphertext: 'c',
    })
    .returning();
  return destination!;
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
