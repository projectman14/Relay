/**
 * @relay/db — PostgreSQL schema, migrations, transactions, and queries.
 *
 * The schema (projects, sources, destinations, events, deliveries,
 * attempts — docs/03-DATA-MODEL.md) and connection/migration tooling are
 * implemented. Repository/query modules and transactional ingest logic are
 * a follow-up feature — this package stays infrastructure, not business
 * logic. See CLAUDE.md "Architecture boundaries".
 */

export { closeDb, createDb, pingDb } from './client.js';
export type { RelayDb, RelayDbConfig, RelayDbHandle } from './client.js';
export * as schema from './schema.js';
