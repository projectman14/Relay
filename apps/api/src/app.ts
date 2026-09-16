import sensible from '@fastify/sensible';
import type { RelayDbHandle } from '@relay/db';
import { pingDb } from '@relay/db';
import type { Redis } from '@relay/redis';
import { pingRedis } from '@relay/redis';
import Fastify, { type FastifyError } from 'fastify';
import { randomUUID } from 'node:crypto';

import type { AuthRateLimitConfig } from './auth.js';
import { apiKeysPlugin } from './api-keys/route.js';
import { deliveriesPlugin } from './deliveries/route.js';
import { dlqPlugin } from './dlq/route.js';
import type { Env } from './env.js';
import { errorEnvelope } from './http-errors.js';
import { ingestionPlugin } from './ingestion/route.js';
import { createLogger } from './logger.js';
import { createManagementMetrics } from './management-metrics.js';
import { createIngestMetrics } from './metrics.js';

export interface AppDependencies {
  env: Env;
  db: RelayDbHandle;
  redis: Redis;
}

/**
 * Builds the Fastify instance: infrastructure endpoints (`/healthz`,
 * `/readyz`, `/metrics`), webhook ingestion (`POST /in/:sourceId`), the
 * operator recovery surface — delivery inspection, DLQ listing, and
 * replay (docs/05-API.md "Deliveries", "DLQ", "Replay") — and the
 * management API-key lifecycle (docs/05-API.md "API keys", ADR-011).
 * Sources/destinations/events CRUD are still a follow-up feature.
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
  const managementMetrics = createManagementMetrics(metrics.registry);
  const authRateLimit: AuthRateLimitConfig = {
    ratePerSecond: env.AUTH_RATE_LIMIT_PER_SECOND,
    burstMultiplier: env.AUTH_RATE_LIMIT_BURST_MULTIPLIER,
    bucketTtlSeconds: env.AUTH_RATE_LIMIT_BUCKET_TTL_SECONDS,
  };

  app.get('/healthz', () => {
    return { status: 'ok' };
  });

  app.get('/readyz', async (_request, reply) => {
    const [dbOk, redisOk] = await Promise.all([pingDb(db), pingRedis(redis)]);

    const ready = dbOk && redisOk;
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
    }),
  );

  await app.register(
    deliveriesPlugin({ db: db.db, redis, metrics: managementMetrics, authRateLimit }),
  );
  await app.register(dlqPlugin({ db: db.db, redis, metrics: managementMetrics, authRateLimit }));
  await app.register(
    apiKeysPlugin({ db: db.db, redis, metrics: managementMetrics, authRateLimit }),
  );

  return app;
}
