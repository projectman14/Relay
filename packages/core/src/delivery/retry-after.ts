/**
 * `Retry-After` parsing — pure string/HTTP-header concern, kept separate
 * from the scheduling decision itself (`retry-policy.ts`'s `nextRetryAt`),
 * per docs/04-DELIVERY-ENGINE.md "Backoff": "`Retry-After` is honored when
 * valid, subject to configured bounds."
 *
 * Returns a bounded delay in milliseconds, or `null` when the header is
 * absent/unparseable/nonsensical. Bounding (not rejecting) an
 * out-of-range value is deliberate: a destination returning an
 * unreasonably large `Retry-After` should not be able to push scheduling
 * arbitrarily far into the future, but the header is still meaningfully
 * "honored" up to the configured bound — see docs/04-DELIVERY-ENGINE.md
 * "Retry-After is honored ... subject to configured bounds" and
 * docs/06-SECURITY.md's general posture of bounding destination-influenced
 * behavior rather than trusting it outright.
 */

const HTTP_DATE_MAX_AGE_TOLERANCE_MS = 0;

/**
 * Parses an HTTP `Retry-After` header value (either delta-seconds, e.g.
 * `"120"`, or an HTTP-date, e.g. `"Wed, 21 Oct 2015 07:28:00 GMT"`) into a
 * clamped delay in milliseconds from `now`.
 *
 * @param maxDelayMs Upper bound the returned delay is clamped to. Callers
 *   should pass `RetryPolicy.maxRetryAfterMs`.
 * @returns The bounded delay in ms, or `null` if the header is missing,
 *   malformed, or resolves to a delay that isn't meaningfully in the
 *   future (an HTTP-date in the past).
 */
export function parseRetryAfter(
  headerValue: string | null | undefined,
  now: Date,
  maxDelayMs: number,
): number | null {
  if (headerValue == null) return null;

  const trimmed = headerValue.trim();
  if (trimmed === '') return null;

  // delta-seconds form: a non-negative integer.
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return null;
    return clamp(seconds * 1000, 0, maxDelayMs);
  }

  // HTTP-date form.
  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) return null;

  const deltaMs = parsedMs - now.getTime();
  if (deltaMs < -HTTP_DATE_MAX_AGE_TOLERANCE_MS) {
    // A date in the past isn't a meaningful future delay.
    return null;
  }

  return clamp(deltaMs, 0, maxDelayMs);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
