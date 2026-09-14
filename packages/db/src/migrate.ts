import { migrate } from 'drizzle-orm/node-postgres/migrator';

import { closeDb, createDb } from './client.js';

/**
 * Applies pending migrations from `./migrations` to DATABASE_URL. Run via
 * `pnpm db:migrate`. This intentionally does not run automatically at
 * application startup, so operators control when schema changes apply.
 */
async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is required to run migrations');
  }

  const handle = createDb({ url });
  try {
    await migrate(handle.db, { migrationsFolder: './migrations' });
    console.log('Migrations applied successfully.');
  } finally {
    await closeDb(handle);
  }
}

main().catch((error: unknown) => {
  console.error('Migration failed:', error);
  process.exitCode = 1;
});
