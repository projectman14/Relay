/**
 * Cross-instance fan-out (ADR-012): subscribes to the single
 * `relay:events` Redis channel on a DEDICATED subscriber connection
 * (never the app's main Redis client — see `packages/redis/src/
 * event-subscriber.ts`'s doc comment for why) and, for every envelope
 * received, hands it to this process's own `WsConnectionRegistry` to fan
 * out to whichever of ITS connections belong to that `projectId`.
 *
 * This is what makes multi-instance operation correct: API instance A's
 * publish (ingestion, or forwarding a worker's event) reaches API
 * instance B's connected clients purely through Redis — neither instance
 * needs to know the other exists or track its connections.
 */

import { subscribeToDeliveryEvents, type DeliveryEventEnvelope, type Redis } from '@relay/redis';
import type { Logger } from 'pino';

import type { WsConnectionRegistry } from './connection-registry.js';
import type { WebSocketMetrics } from './metrics.js';

export interface WsBroadcaster {
  start(): Promise<void>;
}

export function createWsBroadcaster(
  subscriberClient: Redis,
  registry: WsConnectionRegistry,
  metrics: WebSocketMetrics,
  logger: Logger,
): WsBroadcaster {
  return {
    async start(): Promise<void> {
      await subscribeToDeliveryEvents(
        subscriberClient,
        (envelope: DeliveryEventEnvelope) => {
          const endTimer = metrics.broadcastDurationSeconds.startTimer();
          try {
            registry.broadcastToProject(envelope.projectId, JSON.stringify(envelope.event));
          } finally {
            endTimer();
          }
        },
        (raw, error) => {
          logger.warn(
            { err: error, byteLength: raw.length },
            'discarding malformed delivery event envelope from Redis pub/sub',
          );
        },
      );
    },
  };
}
