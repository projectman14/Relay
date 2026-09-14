import { readdirSync } from 'node:fs';

import { closeDb, createDb } from './client.js';

interface AppliedMigrationRow {
  id: number;
  hash: string;
  created_at: string;
}

/**
 * Reports which migrations in `./migrations` have been applied to
 * DATABASE_URL, and which are still pending. Read-only — makes no schema
 * changes. Run via `pnpm db:status`.
 */
async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is required to check migration status');
  }

  const localMigrations = readdirSync('./migrations')
    .filter((file) => file.endsWith('.sql'))
    .sort();

  const handle = createDb({ url });
  try {
    const tableExists = await handle.pool.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'drizzle' AND table_name = '__drizzle_migrations'
       ) AS exists`,
    );

    if (!tableExists.rows[0]?.exists) {
      console.log(`No migrations applied yet. ${localMigrations.length} migration(s) pending:`);
      for (const file of localMigrations) console.log(`  pending  ${file}`);
      return;
    }

    const applied = await handle.pool.query<AppliedMigrationRow>(
      'SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id ASC',
    );

    console.log(`${applied.rows.length} migration(s) applied:`);
    for (const row of applied.rows) {
      console.log(`  applied  ${row.hash}  (${new Date(Number(row.created_at)).toISOString()})`);
    }

    const pendingCount = localMigrations.length - applied.rows.length;
    if (pendingCount > 0) {
      console.log(`${pendingCount} migration(s) pending. Run \`pnpm db:migrate\` to apply.`);
    }
  } finally {
    await closeDb(handle);
  }
}

main().catch((error: unknown) => {
  console.error('Failed to read migration status:', error);
  process.exitCode = 1;
});
