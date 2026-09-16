/**
 * WebSocket metrics (ADR-012, docs/08-OBSERVABILITY.md "WebSocket").
 * Bounded labels only — never a project id, delivery id, event id, API
 * key, or URL (docs/08-OBSERVABILITY.md "Metric cardinality").
 */

import { Counter, Gauge, Histogram, type Registry } from 'prom-client';

export interface WebSocketMetrics {
  connectionsTotal: Counter;
  activeConnections: Gauge;
  /** `reason` bounded to `unauthenticated` | `rate_limited` |
   * `connection_limit_total` | `connection_limit_project`. */
  connectionsRejectedTotal: Counter<'reason'>;
  /** Published to the Redis channel by a producer (ingestion, the
   * delivery executor, replay) — the publish side, not the per-client
   * fan-out side (see `eventsDroppedTotal` for that). */
  eventsPublishedTotal: Counter;
  publishFailuresTotal: Counter;
  /** `reason` bounded to `slow_consumer` | `send_error`. Fan-out
   * (broadcaster -> one WebSocket connection) failures, distinct from
   * `publishFailuresTotal` (producer -> Redis). */
  eventsDroppedTotal: Counter<'reason'>;
  /** `reason` bounded to `client_close` | `heartbeat_timeout` |
   * `slow_consumer` | `server_shutdown` | `auth_timeout` | `error`. */
  disconnectsTotal: Counter<'reason'>;
  broadcastDurationSeconds: Histogram;
}

export function createWebSocketMetrics(registry: Registry): WebSocketMetrics {
  return {
    connectionsTotal: new Counter({
      name: 'relay_websocket_connections_total',
      help: 'Total WebSocket connections accepted (authenticated and registered).',
      registers: [registry],
    }),
    activeConnections: new Gauge({
      name: 'relay_websocket_active_connections',
      help: 'Current number of open, authenticated WebSocket connections.',
      registers: [registry],
    }),
    connectionsRejectedTotal: new Counter({
      name: 'relay_websocket_connections_rejected_total',
      help: 'Total WebSocket connection attempts rejected, by reason.',
      labelNames: ['reason'] as const,
      registers: [registry],
    }),
    eventsPublishedTotal: new Counter({
      name: 'relay_websocket_events_published_total',
      help: 'Total delivery lifecycle events successfully published to the Redis pub/sub channel.',
      registers: [registry],
    }),
    publishFailuresTotal: new Counter({
      name: 'relay_websocket_publish_failures_total',
      help: 'Total delivery lifecycle event publications that failed (Redis unavailable/errored).',
      registers: [registry],
    }),
    eventsDroppedTotal: new Counter({
      name: 'relay_websocket_events_dropped_total',
      help: 'Total events that could not be forwarded to a specific WebSocket connection, by reason.',
      labelNames: ['reason'] as const,
      registers: [registry],
    }),
    disconnectsTotal: new Counter({
      name: 'relay_websocket_disconnects_total',
      help: 'Total WebSocket connections closed, by reason.',
      labelNames: ['reason'] as const,
      registers: [registry],
    }),
    broadcastDurationSeconds: new Histogram({
      name: 'relay_websocket_broadcast_duration_seconds',
      help: 'Time to fan out one Redis pub/sub delivery event to all matching local connections.',
      registers: [registry],
    }),
  };
}
