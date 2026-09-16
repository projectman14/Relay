/**
 * `relay listen <source-id>` — the CLI's primary workflow (README
 * "Quickstart"). Connects to Relay's existing WebSocket event stream
 * (`ws-client.ts`), filters to events belonging to the requested
 * source (the stream itself is project-scoped, not source-scoped —
 * docs/05-API.md "WebSocket" "Subscriptions"), and forwards the
 * original webhook payload for each matching, not-yet-seen event to
 * `--forward-to` (`forwarder.ts`).
 *
 * This process is NOT the delivery system. It observes an
 * already-durable pipeline (ADR-012) and makes a single best-effort
 * local HTTP call per event; nothing here is reported back to Relay,
 * and a local forwarding failure never causes Relay's own retry
 * machinery to do anything differently (README "Failure semantics").
 */

import type { DeliveryEvent } from '@relay/core';
import type { Logger } from 'pino';

import type { ListenConfig } from '../config.js';
import { EventDeduper } from '../dedup.js';
import { forwardWebhook, logForwardOutcome } from '../forwarder.js';
import { fetchDeliveryDetail, fetchDeliveryPayload, RelayApiError } from '../rest-client.js';
import { RelayEventStream } from '../ws-client.js';

/** Event types that represent a delivery actually (re)starting for this
 * event — the only ones worth forwarding. Every other type
 * (in_flight/succeeded/failed/dead) is a status update about a delivery
 * attempt already forwarded once and is logged, never re-forwarded. */
const FORWARDABLE_TYPES = new Set<DeliveryEvent['type']>(['delivery.pending', 'delivery.replayed']);

export interface ListenMetrics {
  connectionAttempts: number;
  reconnects: number;
  eventsReceived: number;
  eventsFiltered: number;
  eventsForwarded: number;
  forwardingFailures: number;
}

function newMetrics(): ListenMetrics {
  return {
    connectionAttempts: 0,
    reconnects: 0,
    eventsReceived: 0,
    eventsFiltered: 0,
    eventsForwarded: 0,
    forwardingFailures: 0,
  };
}

export interface ListenDependencies {
  logger: Logger;
  /** Injectable for tests; defaults to the real implementations. */
  createStream?: (config: ListenConfig, logger: Logger) => RelayEventStream;
  fetchDetailFn?: typeof fetchDeliveryDetail;
  fetchPayloadFn?: typeof fetchDeliveryPayload;
  forwardFn?: typeof forwardWebhook;
  dedup?: EventDeduper;
}

export interface ListenHandle {
  metrics: ListenMetrics;
  /** Resolves once shutdown (stream closed, in-flight forwards aborted,
   * timers cleared) has fully completed. */
  shutdown: () => Promise<void>;
}

export function startListen(config: ListenConfig, deps: ListenDependencies): ListenHandle {
  const logger = deps.logger;
  const metrics = newMetrics();
  const dedup = deps.dedup ?? new EventDeduper();
  const fetchDetailFn = deps.fetchDetailFn ?? fetchDeliveryDetail;
  const fetchPayloadFn = deps.fetchPayloadFn ?? fetchDeliveryPayload;
  const forwardFn = deps.forwardFn ?? forwardWebhook;

  const shutdownController = new AbortController();
  const inFlight = new Set<Promise<void>>();

  const stream =
    deps.createStream?.(config, logger) ??
    new RelayEventStream({ wsUrl: config.wsUrl, apiKey: config.apiKey, logger });

  stream.on('connected', () => {
    metrics.connectionAttempts += 1;
    logger.info({ relayUrl: config.relayUrl.toString() }, 'Connected to Relay');
    logger.info({ sourceId: config.sourceId }, 'Listening for source');
  });

  stream.on('disconnected', ({ code, reason }) => {
    logger.warn({ code, reason }, 'Disconnected');
  });

  stream.on('reconnecting', ({ attempt, delayMs }) => {
    metrics.reconnects += 1;
    logger.info({ attempt, delayMs }, 'Reconnecting');
  });

  stream.on('error', (error) => {
    logger.warn({ err: error }, 'WebSocket error');
  });

  stream.on('event', (event: DeliveryEvent) => {
    metrics.eventsReceived += 1;

    if (event.data.sourceId !== config.sourceId) {
      metrics.eventsFiltered += 1;
      logger.debug(
        { eventType: event.type, sourceId: event.data.sourceId },
        'Ignoring event for a different source',
      );
      return;
    }

    if (!FORWARDABLE_TYPES.has(event.type)) {
      logger.debug(
        { eventType: event.type, deliveryId: event.data.id, status: event.data.status },
        'Delivery status update (not forwarded)',
      );
      return;
    }

    const task = handleForwardableEvent(event);
    inFlight.add(task);
    void task.finally(() => inFlight.delete(task));
  });

  async function handleForwardableEvent(event: DeliveryEvent): Promise<void> {
    const { eventId, id: deliveryId, sourceId } = event.data;

    if (dedup.hasSeenAndMark(eventId)) {
      logger.info({ eventId, deliveryId }, 'Duplicate event, skipping forward');
      return;
    }

    logger.info({ eventId, deliveryId }, 'Forwarding event');

    let detail;
    let payload;
    try {
      [detail, payload] = await Promise.all([
        fetchDetailFn(config.relayUrl, config.apiKey, deliveryId),
        fetchPayloadFn(config.relayUrl, config.apiKey, deliveryId),
      ]);
    } catch (error) {
      metrics.forwardingFailures += 1;
      const status = error instanceof RelayApiError ? error.status : undefined;
      logger.warn(
        { eventId, deliveryId, err: error, status },
        'Forward failed: could not fetch delivery payload from Relay',
      );
      return;
    }

    const outcome = await forwardFn({
      forwardTo: config.forwardTo,
      method: detail.method,
      contentType: payload.contentType ?? detail.contentType,
      headers: detail.headers,
      body: payload.body,
      eventId,
      deliveryId,
      sourceId,
      signal: shutdownController.signal,
    });

    if (outcome.kind === 'success') {
      metrics.eventsForwarded += 1;
    } else {
      metrics.forwardingFailures += 1;
    }
    logForwardOutcome(logger, outcome, { eventId, deliveryId, sourceId });
  }

  stream.start();

  return {
    metrics,
    async shutdown() {
      stream.stop();
      shutdownController.abort();
      await Promise.allSettled([...inFlight]);
      logger.info(metrics, 'relay listen stopped');
    },
  };
}
