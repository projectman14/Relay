import { migrate } from 'drizzle-orm/node-postgres/migrator';

import { closeDb, createDb } from './client.js';

/**
 * Drops and recreates the `public` schema, then reapplies all migrations.
 * Local development only — refuses to run when NODE_ENV=production. Run
 * via `pnpm db:reset`.
 *
 * This is a development convenience, not a production repair tool — see
 * docs/11-OPERATIONS.md "Data safety".
 */
async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('db:reset refuses to run when NODE_ENV=production');
  }

  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is required to reset the database');
  }

  const handle = createDb({ url });
  try {
    // Also drop the `drizzle` schema (the migrator's own
    // `__drizzle_migrations` tracking table) — otherwise the migrator sees
    // migrations already recorded as applied and skips re-running them
    // even though `public` was just wiped.
    await handle.pool.query(
      'DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;',
    );
    await migrate(handle.db, { migrationsFolder: './migrations' });
    console.log('Database reset and migrations reapplied.');
  } finally {
    await closeDb(handle);
  }
}

main().catch((error: unknown) => {
  console.error('Database reset failed:', error);
  process.exitCode = 1;
});
