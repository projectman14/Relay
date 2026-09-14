/**
 * Drizzle table definitions for Relay's durable PostgreSQL state.
 *
 * PostgreSQL is the source of truth for durable Relay state (ADR-001).
 * The full schema (projects, sources, destinations, events, deliveries,
 * attempts — see docs/03-DATA-MODEL.md) is implemented as a follow-up
 * feature; this file currently establishes only where table definitions
 * will live so migration tooling has a valid entry point.
 */

export {};
