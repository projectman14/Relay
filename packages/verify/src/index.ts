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

const VERIFIERS: Readonly<Record<string, SignatureVerifier>> = {
  generic: verifyGenericHmacSha256,
};

/**
 * Looks up the verifier for a source's configured `provider` value.
 * Returns `null` for any provider without an implemented scheme.
 */
export function getVerifierForProvider(provider: string): SignatureVerifier | null {
  return VERIFIERS[provider] ?? null;
}
