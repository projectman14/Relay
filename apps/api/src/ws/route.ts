/**
 * `GET /api/v1/events/stream` — the management WebSocket live-event
 * endpoint (ADR-012, docs/05-API.md "WebSocket"). Authenticates exactly
 * like every other management endpoint (`authenticateApiKey`, ADR-010/
 * ADR-011) — never a separate credential mechanism — and derives the
 * connection's project server-side; a client can never select or
 * subscribe to a different project (docs/06-SECURITY.md "Authorization").
 *
 * ## Two authentication paths, one check
 *
 * - `Authorization: Bearer <key>` header at the WS upgrade request (any
 *   client that can set arbitrary headers — CLI tools, server-to-server,
 *   most non-browser WebSocket libraries): validated in `preValidation`,
 *   BEFORE the connection is upgraded, so an invalid credential or an
 *   exhausted rate-limit bucket gets a real HTTP `401`/`429` and the
 *   upgrade never happens.
 * - No header (a native browser `WebSocket`, which cannot set one):
 *   the connection is upgraded, then given a bounded window
 *   (`authTimeoutMs`) to send one `{"type":"auth","token":"..."}`
 *   message (`first-message-auth.ts`) — closed with code `4401` if that
 *   window elapses or the credential is invalid, `4429` if rate limited.
 *
 * Both paths call the exact same `authenticateApiKey` used by every REST
 * management route — this file never re-implements credential checking,
 * hashing, or rate limiting.
 *
 * ## Connection limits
 *
 * Checked once, authoritatively, at registration time
 * (`WsConnectionRegistry.checkLimits` + `.add`, synchronous, so no
 * intervening `await` can race two connections past a stale count — see
 * that module's doc comment). The header path also gets an early,
 * best-effort check in `preValidation` so an over-limit connection can be
 * rejected with a real HTTP `503` before wasting an upgrade handshake;
 * this is an optimization, not the enforcement point.
 *
 * ## No subscriptions
 *
 * A connection receives every event for its authenticated project —
 * there is no per-destination/per-source/per-type filter (docs/05-API.md
 * "WebSocket" "Subscriptions"). Any message from the client after the
 * initial (optional) auth message is logged and otherwise ignored —
 * there is no other input this endpoint accepts.
 */

import type { RelayDb } from '@relay/db';
import type { Redis } from '@relay/redis';
import type { FastifyPluginAsync } from 'fastify';

import type { AuthRateLimitConfig } from '../auth.js';
import { authenticateApiKey, type AuthenticatedContext } from '../auth.js';
import { errorEnvelope } from '../http-errors.js';
import { WsConnectionRegistry } from './connection-registry.js';
import { waitForAuthMessage } from './first-message-auth.js';
import type { WebSocketMetrics } from './metrics.js';

export interface WsRouteDependencies {
  db: RelayDb;
  redis: Redis;
  metrics: WebSocketMetrics;
  authRateLimit: AuthRateLimitConfig;
  registry: WsConnectionRegistry;
  /** Bounded wait for the first-message auth fallback (browser path). */
  authTimeoutMs: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    wsAuth?: AuthenticatedContext;
  }
}

export function wsRoutePlugin(deps: WsRouteDependencies): FastifyPluginAsync {
  // eslint-disable-next-line @typescript-eslint/require-await
  return async function plugin(instance) {
    instance.get(
      '/api/v1/events/stream',
      {
        websocket: true,
        preValidation: async (request, reply) => {
          const header = request.headers.authorization;
          if (!header) return; // defer to the first-message fallback in the handler

          const result = await authenticateApiKey(
            { db: deps.db, redis: deps.redis },
            { authorizationHeader: header, clientIp: request.ip },
            deps.authRateLimit,
            request.log,
          );

          if (result.outcome === 'authenticated') {
            request.wsAuth = { projectId: result.projectId, apiKeyId: result.apiKeyId };
            const limitCheck = deps.registry.checkLimits(result.projectId);
            if (!limitCheck.allowed) {
              deps.metrics.connectionsRejectedTotal.labels(limitCheck.reason).inc();
              await reply
                .code(503)
                .send(
                  errorEnvelope(
                    'CONNECTION_LIMIT_EXCEEDED',
                    'too many active connections',
                    request.id,
                  ),
                );
            }
            return;
          }

          if (result.outcome === 'rate_limited') {
            deps.metrics.connectionsRejectedTotal.labels('rate_limited').inc();
            await reply
              .code(429)
              .header('retry-after', Math.max(1, Math.ceil(result.retryAfterMs / 1000)))
              .send(errorEnvelope('RATE_LIMITED', 'too many authentication attempts', request.id));
            return;
          }

          deps.metrics.connectionsRejectedTotal.labels('unauthenticated').inc();
          await reply
            .code(401)
            .send(
              errorEnvelope('UNAUTHENTICATED', 'missing or invalid API credential', request.id),
            );
        },
      },
      async (socket, request) => {
        let auth = request.wsAuth;

        if (!auth) {
          const first = await waitForAuthMessage(socket, deps.authTimeoutMs);
          if (!first) {
            deps.metrics.connectionsRejectedTotal.labels('unauthenticated').inc();
            request.log.info('websocket closed: no valid auth message within the timeout window');
            socket.close(4401, 'unauthenticated');
            return;
          }

          const result = await authenticateApiKey(
            { db: deps.db, redis: deps.redis },
            { authorizationHeader: `Bearer ${first.token}`, clientIp: request.ip },
            deps.authRateLimit,
            request.log,
          );

          if (result.outcome === 'rate_limited') {
            deps.metrics.connectionsRejectedTotal.labels('rate_limited').inc();
            socket.close(4429, 'rate limited');
            return;
          }
          if (result.outcome !== 'authenticated') {
            deps.metrics.connectionsRejectedTotal.labels('unauthenticated').inc();
            request.log.info('websocket closed: invalid credential in first-message auth');
            socket.close(4401, 'unauthenticated');
            return;
          }
          auth = { projectId: result.projectId, apiKeyId: result.apiKeyId };
        }

        const limitCheck = deps.registry.checkLimits(auth.projectId);
        if (!limitCheck.allowed) {
          deps.metrics.connectionsRejectedTotal.labels(limitCheck.reason).inc();
          socket.close(4503, limitCheck.reason);
          return;
        }

        const connectionId = deps.registry.add(auth.projectId, socket);
        request.log.info(
          { connectionId, apiKeyId: auth.apiKeyId },
          'websocket connection accepted',
        );

        socket.on('close', () => {
          deps.registry.remove(connectionId, 'client_close');
        });
        socket.on('error', (error) => {
          request.log.warn({ err: error, connectionId }, 'websocket connection error');
        });
        // No client-driven subscriptions/filters (docs/05-API.md
        // "WebSocket" "Subscriptions") — anything received here past the
        // initial auth handshake is simply not part of the protocol.
        socket.on('message', () => {
          request.log.debug({ connectionId }, 'ignoring unexpected post-auth message');
        });
      },
    );
  };
}

export { WsConnectionRegistry };
