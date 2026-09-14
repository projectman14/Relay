import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';

import * as schema from './schema.js';

export interface RelayDbConfig {
  /** e.g. postgres://user:pass@localhost:5432/relay */
  url: string;
  /** Maximum pooled connections. Defaults to 10. */
  maxConnections?: number;
}

export type RelayDb = NodePgDatabase<typeof schema>;

export interface RelayDbHandle {
  pool: pg.Pool;
  db: RelayDb;
}

export function createDb(config: RelayDbConfig): RelayDbHandle {
  const pool = new pg.Pool({
    connectionString: config.url,
    max: config.maxConnections ?? 10,
  });

  const db = drizzle(pool, { schema });

  return { pool, db };
}

export async function closeDb(handle: RelayDbHandle): Promise<void> {
  await handle.pool.end();
}

export async function pingDb(handle: RelayDbHandle): Promise<boolean> {
  try {
    await handle.pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}
