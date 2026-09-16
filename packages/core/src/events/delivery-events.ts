/**
 * The delivery WebSocket live-event contract (docs/05-API.md "WebSocket",
 * ADR-012). Pure domain types and a pure builder/validator — no Fastify,
 * ioredis, or transport concerns here, per this package's architecture
 * boundary (see this file's module, CLAUDE.md "packages/core").
 *
 * This is a small, deliberately stable set of six lifecycle events
 * (docs/04-DELIVERY-ENGINE.md "State machine"), NOT a mirror of every
 * internal implementation detail — a lease renewal, an admission-control
 * rejection reason, or a circuit-breaker transition never appears here.
 * `PAUSED` (circuit-open) is likewise not a wire event: it is an internal
 * scheduling state, not something an operator dashboard needs a live push
 * for today.
 *
 * `data` uses ONE stable shape across every event type (including
 * `delivery.replayed`, which adds the optional `replayedFrom` field)
 * rather than a different payload per type — simpler for a client to
 * parse, and it's the same delivery-summary shape already returned by the
 * REST inspection endpoints (`GET /api/v1/deliveries/:id`), so an operator
 * UI can reuse one type for both.
 *
 * `sourceId` (packages/cli's `relay listen <source-id>`, docs/05-API.md
 * "WebSocket"): the WebSocket stream is project-scoped, not
 * source-scoped — a connection receives every event for its project.
 * A consumer that only cares about one source (the CLI's primary use
 * case) needs to filter locally, which requires the source identity to
 * be present on the event itself. This is the smallest change that
 * enables that: every delivery traces back to exactly one immutable
 * `events` row, which has always had a `sourceId` (`docs/03-DATA-MODEL.md`
 * "events") — this field surfaces that existing, already-durable fact,
 * not a new concept.
 */

export const DELIVERY_EVENT_PROTOCOL_VERSION = 1;

export const DELIVERY_EVENT_TYPES = [
  'delivery.pending',
  'delivery.in_flight',
  'delivery.succeeded',
  'delivery.failed',
  'delivery.dead',
  'delivery.replayed',
] as const;

export type DeliveryEventType = (typeof DELIVERY_EVENT_TYPES)[number];

/** The delivery statuses a WebSocket event ever reports — deliberately a
 * subset of `@relay/core`'s full `DeliveryStatus` (excludes `paused`; see
 * module doc). */
export type DeliveryEventStatus = 'pending' | 'in_flight' | 'succeeded' | 'failed' | 'dead';

export interface DeliveryEventData {
  id: string;
  eventId: string;
  /** The inbound source (`sources.id`) the underlying webhook event was
   * ingested from — see module doc. */
  sourceId: string;
  destinationId: string;
  status: DeliveryEventStatus;
  attemptCount: number;
  /** Present only on `delivery.replayed`: the original delivery this new
   * delivery was replayed from (docs/04-DELIVERY-ENGINE.md "Replay"). */
  replayedFrom?: string;
}

export interface DeliveryEvent {
  version: typeof DELIVERY_EVENT_PROTOCOL_VERSION;
  type: DeliveryEventType;
  timestamp: string;
  data: DeliveryEventData;
}

export function createDeliveryEvent(
  type: DeliveryEventType,
  data: DeliveryEventData,
  now: Date,
): DeliveryEvent {
  return {
    version: DELIVERY_EVENT_PROTOCOL_VERSION,
    type,
    timestamp: now.toISOString(),
    data,
  };
}

function isDeliveryEventStatus(value: unknown): value is DeliveryEventStatus {
  return (
    value === 'pending' ||
    value === 'in_flight' ||
    value === 'succeeded' ||
    value === 'failed' ||
    value === 'dead'
  );
}

/**
 * A defensive structural check for a value read back off the wire (Redis
 * pub/sub message, WebSocket frame) — never trust an external byte stream
 * to already be a well-typed `DeliveryEvent`. Used by
 * `packages/redis`'s subscriber so one malformed message never crashes
 * the broadcaster loop or gets forwarded to a client as-is.
 */
export function isValidDeliveryEvent(value: unknown): value is DeliveryEvent {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;

  if (candidate.version !== DELIVERY_EVENT_PROTOCOL_VERSION) return false;
  if (typeof candidate.type !== 'string') return false;
  if (!(DELIVERY_EVENT_TYPES as readonly string[]).includes(candidate.type)) return false;
  if (typeof candidate.timestamp !== 'string') return false;

  const data = candidate.data;
  if (typeof data !== 'object' || data === null) return false;
  const d = data as Record<string, unknown>;
  if (typeof d.id !== 'string') return false;
  if (typeof d.eventId !== 'string') return false;
  if (typeof d.sourceId !== 'string') return false;
  if (typeof d.destinationId !== 'string') return false;
  if (!isDeliveryEventStatus(d.status)) return false;
  if (typeof d.attemptCount !== 'number') return false;
  if (d.replayedFrom !== undefined && typeof d.replayedFrom !== 'string') return false;

  return true;
}
