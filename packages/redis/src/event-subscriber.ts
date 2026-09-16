/**
 * Subscribing side of the delivery WebSocket live-event channel
 * (ADR-012).
 *
 * ## Dedicated connection required
 *
 * Once an ioredis client issues `SUBSCRIBE`, that connection enters
 * subscriber mode and can no longer run ordinary commands (this is a
 * Redis protocol constraint, not an ioredis limitation) — see
 * https://redis.io/docs/latest/develop/interact/pubsub/. Callers MUST
 * pass a Redis client created and used ONLY for this purpose, never the
 * same client used for scheduling (`scheduler.ts`), rate limiting, or any
 * other normal command. `apps/api/src/app.ts` creates a second
 * `createRedisClient` connection specifically for this.
 *
 * ## Never crashes on a malformed message
 *
 * A message that isn't valid JSON, or doesn't structurally match
 * `DeliveryEventEnvelope`, is reported via `onParseError` (for
 * logging/metrics) and otherwise discarded — never thrown, which would
 * take down the whole subscriber loop over one bad message. This channel
 * is never fed anything but this process's own publishers today, but the
 * subscriber does not assume that will always be true.
 */

import { isValidDeliveryEvent } from '@relay/core';
import type { Redis } from 'ioredis';

import type { DeliveryEventEnvelope } from './event-publisher.js';
import { DELIVERY_EVENTS_CHANNEL } from './keys.js';

export type DeliveryEventListener = (envelope: DeliveryEventEnvelope) => void;
export type DeliveryEventParseErrorListener = (raw: string, error: unknown) => void;

function isEnvelopeShaped(value: unknown): value is DeliveryEventEnvelope {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.projectId === 'string' && isValidDeliveryEvent(candidate.event);
}

/**
 * Attaches the message listener and issues `SUBSCRIBE`. `onEvent` is
 * called synchronously for every well-formed message on
 * `DELIVERY_EVENTS_CHANNEL` — callers that need to fan out to many
 * WebSocket connections should keep this handler fast and non-blocking
 * (see `apps/api/src/ws/broadcaster.ts`), since ioredis delivers pub/sub
 * messages to this listener serially on one connection.
 */
export async function subscribeToDeliveryEvents(
  client: Redis,
  onEvent: DeliveryEventListener,
  onParseError?: DeliveryEventParseErrorListener,
): Promise<void> {
  client.on('message', (channel: string, message: string) => {
    if (channel !== DELIVERY_EVENTS_CHANNEL) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch (error) {
      onParseError?.(message, error);
      return;
    }

    if (!isEnvelopeShaped(parsed)) {
      onParseError?.(message, new Error('malformed delivery event envelope'));
      return;
    }

    onEvent(parsed);
  });

  await client.subscribe(DELIVERY_EVENTS_CHANNEL);
}

export async function unsubscribeFromDeliveryEvents(client: Redis): Promise<void> {
  await client.unsubscribe(DELIVERY_EVENTS_CHANNEL);
}
