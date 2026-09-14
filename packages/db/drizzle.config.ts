import { defineConfig } from 'drizzle-kit';

/**
 * Migration tooling configuration. The Relay data model (projects, sources,
 * destinations, events, deliveries, attempts — see docs/03-DATA-MODEL.md)
 * is implemented as a follow-up feature; `src/schema.ts` currently only
 * establishes where table definitions will live.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './migrations',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5432/relay',
  },
  strict: true,
  verbose: true,
});
