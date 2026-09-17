/**
 * @relay/verify — provider-specific signature verification over raw bytes.
 *
 * Verification always operates on the raw request bytes captured at ingest,
 * never on parsed/re-serialized JSON. See ADR-006 and CLAUDE.md security
 * invariants.
 *
 * Only the `generic` provider (HMAC-SHA256, see `generic-hmac.ts`) is
 * implemented. Named-provider schemes (Stripe, GitHub, Shopify, Twilio,
 * Clerk) are a follow-up feature — `getVerifierForProvider` returns `null`
 * for any provider it doesn't recognize, and callers must treat that as a
 * configuration error (fail closed) when a source has a secret configured,
 * rather than silently skipping verification.
 *
 * `SUPPORTED_PROVIDERS` is the single source of truth for "which provider
 * values actually have an implemented verifier" — `apps/api/src/sources/
 * route.ts` derives its Zod enum from this array (rather than
 * hand-maintaining a second copy of the string `"generic"`) so source
 * creation rejects an unimplemented provider value up front, instead of
 * accepting it and only discovering the gap at ingest time.
 */

export { GENERIC_SIGNATURE_HEADER, verifyGenericHmacSha256 } from './generic-hmac.js';
export type { SignatureVerificationResult } from './generic-hmac.js';

import { verifyGenericHmacSha256 } from './generic-hmac.js';
import type { SignatureVerificationResult } from './generic-hmac.js';

export type SignatureVerifier = (input: {
  rawBody: Buffer;
  signatureHeaderValue: string | null | undefined;
  secret: Buffer;
}) => SignatureVerificationResult;

/** Every provider value with an implemented verifier — extend this (and
 * add the corresponding entry to `VERIFIERS` below) the day a named
 * scheme is actually implemented, never before. */
export const SUPPORTED_PROVIDERS = ['generic'] as const;
export type SupportedProvider = (typeof SUPPORTED_PROVIDERS)[number];

const VERIFIERS: Readonly<Record<SupportedProvider, SignatureVerifier>> = {
  generic: verifyGenericHmacSha256,
};

/**
 * Looks up the verifier for a source's configured `provider` value.
 * Returns `null` for any provider without an implemented scheme. Accepts
 * a plain `string`, not `SupportedProvider` — this is the runtime safety
 * net for whatever value is actually persisted on a source row (defense
 * in depth alongside creation-time validation), so it must not assume
 * the value was already validated.
 */
export function getVerifierForProvider(provider: string): SignatureVerifier | null {
  return VERIFIERS[provider as SupportedProvider] ?? null;
}
