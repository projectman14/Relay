/**
 * The shared "publish, but never let it matter" boundary for apps/api's
 * two WebSocket event producers (ingestion's initial `delivery.pending`,
 * replay's `delivery.replayed`). Centralizes the try/catch + metric +
 * log shape once rather than duplicating it at each call site (ADR-012).
 *
 * Always called AFTER the corresponding PostgreSQL transaction has
 * already committed — never before (docs/05-API.md "WebSocket" "Failure
 * semantics"). Never awaited into a response path that must not depend
 * on Redis: call sites use `void publishDeliveryEventBestEffort(...)`
 * (fire-and-forget) precisely where an ingest/replay response's latency
 * or success must never depend on Redis being reachable.
 */

import { publishDeliveryEvent, type DeliveryEventEnvelope, type Redis } from '@relay/redis';

import type { WebSocketMetrics } from './metrics.js';

/** Minimal logging surface — structurally compatible with both Pino's
 * `Logger` and Fastify's `FastifyBaseLogger` (see `auth.ts`'s
 * `AuthWarnLogger` for the same pattern), so callers can pass
 * `request.log` directly. */
export interface PublishWarnLogger {
  warn(obj: unknown, msg?: string): void;
}

export async function publishDeliveryEventBestEffort(
  redis: Redis,
  envelope: DeliveryEventEnvelope,
  metrics: WebSocketMetrics,
  logger: PublishWarnLogger,
): Promise<void> {
  try {
    await publishDeliveryEvent(redis, envelope);
    metrics.eventsPublishedTotal.inc();
  } catch (error) {
    metrics.publishFailuresTotal.inc();
    logger.warn(
      { err: error, deliveryId: envelope.event.data.id, eventType: envelope.event.type },
      'failed to publish websocket delivery event — delivery state is unaffected, clients may miss this notification',
    );
  }
}
