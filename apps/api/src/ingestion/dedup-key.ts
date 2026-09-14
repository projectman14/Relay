/**
 * Deduplication key derivation for inbound webhooks.
 *
 * docs/03-DATA-MODEL.md and docs/04-DELIVERY-ENGINE.md describe the
 * *storage/uniqueness* semantics of `dedup_key` in detail (scoped to
 * source, nullable, only non-null keys participate) but do not say how a
 * request's dedup key is derived — this was an explicitly open design
 * item from the documentation review that predates this PR ("dedup-key
 * derivation"). Different providers put a natural idempotency key in
 * different places (a header, a body field like Stripe's `id`), and no
 * named-provider integration exists yet (only the `generic` provider is
 * implemented — see packages/verify).
 *
 * Resolution for this PR: the generic case reads the `Idempotency-Key`
 * HTTP header (a well-known convention, not invented here) if present;
 * otherwise the event has no dedup key and is independently processable.
 * This is deliberately provider-agnostic and does not preclude a future
 * provider-specific strategy (e.g. reading a parsed body field) — it is
 * flagged as provisional, not a final multi-provider design.
 */

const DEDUP_KEY_HEADER = 'idempotency-key';

export function extractDedupKey(
  headers: Record<string, string | string[] | undefined>,
): string | null {
  const raw = headers[DEDUP_KEY_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}
