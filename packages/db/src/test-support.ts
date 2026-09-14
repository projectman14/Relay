/**
 * Shared support for real-PostgreSQL integration tests. Vitest runs test
 * files in parallel by default; if every DB test file migrated into the
 * same database's `public`/`drizzle` schemas, their `beforeAll` hooks
 * would race to drop/recreate the same schemas concurrently (each file
 * needs a guaranteed-clean slate — see docs/07-TESTING.md "migration
 * applies to a clean database"). Instead, each test file gets its own
 * throwaway database, created fresh and dropped afterward, so files never
 * interfere with each other regardless of execution order.
 *
 * Not exported from the package's public entry point (`index.ts`) — this
 * is test infrastructure, not part of `@relay/db`'s runtime API.
 */

import { randomBytes } from 'node:crypto';

import { closeDb, createDb, type RelayDbHandle } from './client.js';

const BASE_DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5432/relay';

function withDatabaseName(url: string, databaseName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

export interface IsolatedTestDb {
  handle: RelayDbHandle;
  /** Drops the connection and the throwaway database. Call in `afterAll`. */
  teardown: () => Promise<void>;
}

/**
 * Creates a fresh, uniquely-named database on the same PostgreSQL server
 * as `DATABASE_URL` (falling back to the docker-compose default), and
 * returns a `RelayDbHandle` connected to it. Callers still run their own
 * migrations against `handle.db` — this only handles database
 * creation/teardown, not schema setup.
 */
export async function createIsolatedTestDb(namePrefix: string): Promise<IsolatedTestDb> {
  const databaseName = `relay_test_${namePrefix}_${randomBytes(4).toString('hex')}`;

  const admin = createDb({ url: BASE_DATABASE_URL });
  try {
    await admin.pool.query(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await closeDb(admin);
  }

  const handle = createDb({ url: withDatabaseName(BASE_DATABASE_URL, databaseName) });

  const teardown = async (): Promise<void> => {
    await closeDb(handle);
    const cleanupAdmin = createDb({ url: BASE_DATABASE_URL });
    try {
      await cleanupAdmin.pool.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
    } finally {
      await closeDb(cleanupAdmin);
    }
  };

  return { handle, teardown };
}
