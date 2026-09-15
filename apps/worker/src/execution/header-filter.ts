/**
 * Constructs the outbound request headers sent to a destination from the
 * original event's stored inbound headers (docs/04-DELIVERY-ENGINE.md
 * doesn't specify header forwarding, so this follows the task's explicit
 * constraints directly: forward relevant webhook headers, never hop-by-hop
 * headers, never Relay-internal authentication headers, never internal
 * metadata).
 *
 * `event.headers` is stored as `jsonb` with no narrower column type (see
 * `packages/db/src/schema.ts`), so it round-trips as `unknown` here —
 * treated defensively as a plain string/string-array map rather than
 * trusted blindly.
 */

import { GENERIC_SIGNATURE_HEADER } from '@relay/verify';

/** RFC 7230 §6.1 — meaningful only between a client and the immediate
 * next hop, never safe to forward transparently to a different origin. */
const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/**
 * Headers excluded for reasons other than hop-by-hop semantics:
 * - `host` — meaningful only for the original inbound request; the
 *   outbound HTTP client derives its own from the destination URL.
 * - `content-length` — recomputed by the HTTP client from the actual
 *   outbound body; forwarding the inbound value could mismatch it.
 * - `content-type` — set explicitly from `event.contentType` below rather
 *   than forwarded verbatim, since it's tracked as its own column.
 * - `authorization` / `cookie` — inbound credentials meant for Relay's
 *   ingest endpoint (or whatever the provider believed it was calling),
 *   never appropriate to replay to an unrelated destination.
 * - `GENERIC_SIGNATURE_HEADER` (`x-relay-signature`) — Relay's own
 *   inbound signature-verification header; meaningless (and potentially
 *   misleading) to a destination.
 * - `expect` — avoids 100-continue negotiation complexity with the
 *   destination for no benefit here.
 */
const EXCLUDED_HEADERS: ReadonlySet<string> = new Set([
  ...HOP_BY_HOP_HEADERS,
  'host',
  'content-length',
  'content-type',
  'authorization',
  'cookie',
  'expect',
  GENERIC_SIGNATURE_HEADER,
]);

function normalizeHeaderValue(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const strings = value.filter((entry): entry is string => typeof entry === 'string');
    return strings.length > 0 ? strings.join(', ') : null;
  }
  return null;
}

export interface BuildOutboundHeadersInput {
  eventHeaders: unknown;
  contentType: string | null;
  deliveryId: string;
  eventId: string;
  attemptNumber: number;
}

/**
 * Relay's own outbound metadata headers — not part of the original
 * webhook, added so a destination can correlate/debug a delivery. Kept
 * deliberately minimal (no payload data, nothing unbounded).
 */
export function buildOutboundHeaders(input: BuildOutboundHeadersInput): Record<string, string> {
  const headers: Record<string, string> = {};

  if (input.eventHeaders != null && typeof input.eventHeaders === 'object') {
    for (const [rawName, rawValue] of Object.entries(
      input.eventHeaders as Record<string, unknown>,
    )) {
      const name = rawName.toLowerCase();
      if (EXCLUDED_HEADERS.has(name) || name.startsWith('x-forwarded-') || name === 'forwarded') {
        continue;
      }
      const value = normalizeHeaderValue(rawValue);
      if (value !== null) headers[name] = value;
    }
  }

  headers['content-type'] = input.contentType ?? 'application/octet-stream';
  headers['user-agent'] = 'Relay-Webhook/1.0';
  headers['x-relay-delivery-id'] = input.deliveryId;
  headers['x-relay-event-id'] = input.eventId;
  headers['x-relay-attempt'] = String(input.attemptNumber);

  return headers;
}
