/**
 * @relay/verify — provider-specific signature verification over raw bytes.
 *
 * Verification always operates on the raw request bytes captured at ingest,
 * never on parsed/re-serialized JSON. See ADR-006 and CLAUDE.md security
 * invariants.
 *
 * Provider verifiers are implemented as a follow-up feature; this module
 * currently only establishes the package shape.
 */

export const RELAY_VERIFY_PACKAGE = '@relay/verify';
