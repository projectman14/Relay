/**
 * Generic HMAC-SHA256 webhook signature verification.
 *
 * No named-provider scheme (Stripe, GitHub, Shopify, Twilio, Clerk — the
 * "representative providers" in docs/01-PRD.md) is implemented anywhere in
 * this project yet, so there is nothing to reuse and nothing documented to
 * match. This is a new, minimal, provider-agnostic scheme introduced to
 * make "a source with signature verification configured" concretely
 * testable for the `generic` provider value (see docs/03-DATA-MODEL.md
 * "sources"): HMAC-SHA256 of the raw request body, keyed by the source's
 * signing secret, sent as `X-Relay-Signature: sha256=<hex>`. This is not a
 * documented architectural decision — it does not reverse or conflict with
 * anything in docs/06-SECURITY.md, which describes signature verification
 * in general terms without naming a header/algorithm for the generic case
 * — so it does not warrant an ADR, but it IS a new convention future PRs
 * (and this project's own docs) should treat as provisional until a
 * concrete provider format makes it moot or docs/06-SECURITY.md is
 * updated to ratify it.
 *
 * Verification always operates on the raw request bytes (ADR-006) — never
 * on parsed/re-serialized JSON.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export const GENERIC_SIGNATURE_HEADER = 'x-relay-signature';

export type SignatureVerificationResult = { valid: true } | { valid: false; reason: string };

const SIGNATURE_HEADER_PATTERN = /^sha256=([0-9a-f]+)$/i;

export function verifyGenericHmacSha256(input: {
  rawBody: Buffer;
  signatureHeaderValue: string | null | undefined;
  secret: Buffer;
}): SignatureVerificationResult {
  if (input.signatureHeaderValue == null || input.signatureHeaderValue.trim() === '') {
    return { valid: false, reason: 'missing signature header' };
  }

  const match = SIGNATURE_HEADER_PATTERN.exec(input.signatureHeaderValue.trim());
  if (!match) {
    return { valid: false, reason: 'malformed signature header' };
  }

  const providedHex = match[1] ?? '';
  const expectedHex = createHmac('sha256', input.secret).update(input.rawBody).digest('hex');

  const provided = Buffer.from(providedHex, 'hex');
  const expected = Buffer.from(expectedHex, 'hex');

  // timingSafeEqual throws on length mismatch rather than returning false;
  // check lengths first so a short/garbage header can't leak timing info
  // either (and can't crash the comparison).
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return { valid: false, reason: 'signature mismatch' };
  }

  return { valid: true };
}
