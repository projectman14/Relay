import { defineConfig } from 'drizzle-kit';

/**
 * Migration tooling configuration for the Relay data model (projects,
 * sources, destinations, events, deliveries, attempts) defined in
 * `src/schema.ts` — see docs/03-DATA-MODEL.md.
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
