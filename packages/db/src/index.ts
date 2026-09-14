/**
 * @relay/db — PostgreSQL schema, migrations, transactions, and queries.
 *
 * Domain query modules (events, deliveries, attempts, etc.) are a follow-up
 * feature; this package currently establishes connection lifecycle and
 * migration tooling only. See CLAUDE.md "Architecture boundaries".
 */

export { closeDb, createDb, pingDb } from './client.js';
export type { RelayDb, RelayDbConfig, RelayDbHandle } from './client.js';
export * as schema from './schema.js';
