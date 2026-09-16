/**
 * Publishing side of the delivery WebSocket live-event channel
 * (ADR-012). A thin wrapper over Redis `PUBLISH` — no Lua, no
 * atomicity concerns, since a single `PUBLISH` command is already
 * atomic and this is fire-and-forget notification, never a correctness
 * dependency (docs/02-ARCHITECTURE.md "Redis is disposable").
 *
 * Callers (ingestion, the delivery executor, replay) are expected to call
 * this AFTER the corresponding PostgreSQL transaction has committed, and
 * to treat a failure here as non-fatal: log/metric it, never fail or roll
 * back the caller's own operation because a live-notification publish
 * didn't go through.
 */

import type { DeliveryEvent } from '@relay/core';
import type { Redis } from 'ioredis';

import { DELIVERY_EVENTS_CHANNEL } from './keys.js';

/**
 * The envelope actually put on the wire over Redis pub/sub: the domain
 * event plus the `projectId` it belongs to. `projectId` is transport-only
 * metadata used by the broadcaster to filter which WebSocket connections
 * should receive it — it is never forwarded to a WebSocket client as
 * part of the event itself (a connection is already scoped to exactly
 * one project; see `apps/api/src/ws`).
 */
export interface DeliveryEventEnvelope {
  projectId: string;
  event: DeliveryEvent;
}

export async function publishDeliveryEvent(
  client: Redis,
  envelope: DeliveryEventEnvelope,
): Promise<void> {
  await client.publish(DELIVERY_EVENTS_CHANNEL, JSON.stringify(envelope));
}
