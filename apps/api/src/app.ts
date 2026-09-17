import sensible from '@fastify/sensible';
import websocketPlugin from '@fastify/websocket';
import type { RelayDbHandle } from '@relay/db';
import { pingDb } from '@relay/db';
import type { Redis } from '@relay/redis';
import { pingRedis } from '@relay/redis';
import Fastify, { type FastifyError } from 'fastify';
import { randomUUID } from 'node:crypto';
import { collectDefaultMetrics } from 'prom-client';

import type { AuthRateLimitConfig } from './auth.js';
import { apiKeysPlugin } from './api-keys/route.js';
import { deliveriesPlugin } from './deliveries/route.js';
import { destinationsPlugin } from './destinations/route.js';
import { dlqPlugin } from './dlq/route.js';
import type { Env } from './env.js';
import { eventsPlugin } from './events/route.js';
import { errorEnvelope } from './http-errors.js';
import { ingestionPlugin } from './ingestion/route.js';
import { createLogger } from './logger.js';
import { createManagementMetrics } from './management-metrics.js';
import { createIngestMetrics } from './metrics.js';
import { sourcesPlugin } from './sources/route.js';
import { createWsBroadcaster } from './ws/broadcaster.js';
import { WsConnectionRegistry } from './ws/connection-registry.js';
import { createWebSocketMetrics } from './ws/metrics.js';
import { wsRoutePlugin } from './ws/route.js';

export interface AppDependencies {
  env: Env;
  db: RelayDbHandle;
  redis: Redis;
  /**
   * A Redis connection used ONLY for `SUBSCRIBE` (ADR-012) — never the
   * same client as `redis` above (see `packages/redis/src/
   * event-subscriber.ts`'s doc comment). Optional: every production
   * entrypoint (`index.ts`) supplies one, but many existing tests build
   * an app that never exercises the WebSocket stream and don't need to
   * provision a second connection just to satisfy this parameter — when
   * omitted, the WebSocket endpoint still exists, still authenticates,
   * and still tracks connections, it just never receives any events
   * (an acceptable degradation, since the stream is best-effort by
   * design either way).
   */
  wsRedisSubscriber?: Redis;
}

/**
 * Builds the Fastify instance: infrastructure endpoints (`/healthz`,
 * `/readyz`, `/metrics`), webhook ingestion (`POST /in/:sourceId`), the
 * operator recovery surface — delivery inspection, DLQ listing, and
 * replay (docs/05-API.md "Deliveries", "DLQ", "Replay") — the
 * management API-key lifecycle (docs/05-API.md "API keys", ADR-011),
 * source/destination management (docs/05-API.md "Sources",
 * "Destinations", ADR-015), and read-only event inspection
 * (docs/05-API.md "Events"). Event-level replay and event mutation are
 * still a follow-up feature.
 *
 * Return type is inferred rather than annotated as `FastifyInstance`: the
 * custom Pino `loggerInstance` narrows the instance's logger type beyond
 * Fastify's default `FastifyBaseLogger`.
 */
export async function buildApp(deps: AppDependencies) {
  const { env, db, redis } = deps;

  const app = Fastify({
    loggerInstance: createLogger(env),
    genReqId: () => randomUUID(),
    bodyLimit: env.INGEST_MAX_BODY_BYTES,
    // Only resolve `request.ip` from forwarded headers when the
    // deployment explicitly opts in (env.ts's `TRUST_PROXY` doc) — never
    // trust arbitrary forwarded headers by default (docs/06-SECURITY.md).
    trustProxy: env.TRUST_PROXY,
  });

  await app.register(sensible);

  // Must be registered before any other route (including /healthz below)
  // — @fastify/websocket's own requirement, so it can intercept upgrade
  // requests across every route registered after it, including closing
  // the connection cleanly on any route that isn't a websocket route.
  await app.register(websocketPlugin, {
    options: { maxPayload: env.WS_MAX_MESSAGE_BYTES },
  });

  // Uncaught errors (framework errors, unexpected exceptions not already
  // handled by a route) never leak internals to the caller — see
  // docs/05-API.md "Conventions": "Never expose SQL errors, stack traces,
  // credentials, or internal topology."
  app.setErrorHandler((error: FastifyError, request, reply) => {
    request.log.error({ err: error }, 'unhandled request error');
    const statusCode = error.statusCode ?? 500;
    reply
      .code(statusCode)
      .send(errorEnvelope(error.code ?? 'INTERNAL_ERROR', 'request failed', request.id));
  });

  const metrics = createIngestMetrics();
  // Standard Node/process runtime metrics (docs/08-OBSERVABILITY.md
  // "Runtime": process memory, CPU, event-loop lag) on the same shared
  // registry every other apps/api metric already registers to — never a
  // second registry, so /metrics below exposes these alongside the
  // existing Relay-specific ones with a single collector call.
  collectDefaultMetrics({ register: metrics.registry });
  const managementMetrics = createManagementMetrics(metrics.registry);
  const wsMetrics = createWebSocketMetrics(metrics.registry);
  const authRateLimit: AuthRateLimitConfig = {
    ratePerSecond: env.AUTH_RATE_LIMIT_PER_SECOND,
    burstMultiplier: env.AUTH_RATE_LIMIT_BURST_MULTIPLIER,
    bucketTtlSeconds: env.AUTH_RATE_LIMIT_BUCKET_TTL_SECONDS,
  };

  const wsRegistry = new WsConnectionRegistry(
    app.log,
    wsMetrics,
    {
      maxTotalConnections: env.WS_MAX_TOTAL_CONNECTIONS,
      maxConnectionsPerProject: env.WS_MAX_CONNECTIONS_PER_PROJECT,
    },
    { intervalMs: env.WS_HEARTBEAT_INTERVAL_MS },
    { maxBufferedBytes: env.WS_MAX_BUFFERED_BYTES },
  );

  app.get('/healthz', () => {
    return { status: 'ok' };
  });

  // PostgreSQL-only: readiness reflects what the API's core durability
  // guarantee actually depends on (docs/08-OBSERVABILITY.md "Health":
  // "designed per runtime rather than blindly requiring every
  // dependency"). Every Redis use in this process already tolerates
  // Redis being unavailable without it affecting correctness —
  // ingestion's post-commit scheduling is fire-and-forget
  // (docs/02-ARCHITECTURE.md "Ingest path"; PR21), replay's scheduling
  // call is the same best-effort shape, auth rate limiting fails *open*
  // on a Redis error rather than locking operators out (`auth.ts`), and
  // WebSocket live events are documented best-effort. None of that is an
  // essential dependency for "is this process ready to accept and
  // durably persist a webhook" — so a Redis outage alone must not pull
  // the API out of a load balancer's rotation. Redis is still checked
  // and reported here so operators can see it's degraded even though it
  // doesn't affect the ready/not-ready determination.
  app.get('/readyz', async (_request, reply) => {
    const [dbOk, redisOk] = await Promise.all([pingDb(db), pingRedis(redis)]);

    const ready = dbOk;
    const body = {
      status: ready ? 'ready' : 'not-ready',
      dependencies: {
        postgres: dbOk ? 'up' : 'down',
        redis: redisOk ? 'up' : 'down',
      },
    };

    if (!ready) {
      return reply.status(503).send(body);
    }
    return body;
  });

  app.get('/metrics', async (_request, reply) => {
    reply.header('content-type', metrics.registry.contentType);
    return metrics.registry.metrics();
  });

  await app.register(
    ingestionPlugin({
      db: db.db,
      encryptionKey: env.ENCRYPTION_KEY,
      maxBodyBytes: env.INGEST_MAX_BODY_BYTES,
      metrics,
      redis,
      wsMetrics,
    }),
  );

  await app.register(
    deliveriesPlugin({ db: db.db, redis, metrics: managementMetrics, authRateLimit, wsMetrics }),
  );
  await app.register(dlqPlugin({ db: db.db, redis, metrics: managementMetrics, authRateLimit }));
  await app.register(
    apiKeysPlugin({ db: db.db, redis, metrics: managementMetrics, authRateLimit }),
  );
  await app.register(
    sourcesPlugin({
      db: db.db,
      redis,
      metrics: managementMetrics,
      authRateLimit,
      encryptionKey: env.ENCRYPTION_KEY,
    }),
  );
  await app.register(
    destinationsPlugin({
      db: db.db,
      redis,
      metrics: managementMetrics,
      authRateLimit,
      encryptionKey: env.ENCRYPTION_KEY,
    }),
  );
  await app.register(eventsPlugin({ db: db.db, redis, metrics: managementMetrics, authRateLimit }));

  await app.register(
    wsRoutePlugin({
      db: db.db,
      redis,
      metrics: wsMetrics,
      authRateLimit,
      registry: wsRegistry,
      authTimeoutMs: env.WS_AUTH_TIMEOUT_MS,
    }),
  );

  wsRegistry.startHeartbeat();

  let broadcasterStarted = false;
  if (deps.wsRedisSubscriber) {
    const broadcaster = createWsBroadcaster(deps.wsRedisSubscriber, wsRegistry, wsMetrics, app.log);
    await broadcaster.start();
    broadcasterStarted = true;
  }
  if (!broadcasterStarted) {
    app.log.warn(
      'no wsRedisSubscriber provided — the WebSocket endpoint will accept connections but never receive events',
    );
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  app.addHook('onClose', async () => {
    wsRegistry.stopHeartbeat();
    wsRegistry.closeAll();
  });

  return app;
}
