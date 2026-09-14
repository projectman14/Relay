import sensible from '@fastify/sensible';
import type { RelayDbHandle } from '@relay/db';
import { pingDb } from '@relay/db';
import type { Redis } from '@relay/redis';
import { pingRedis } from '@relay/redis';
import Fastify, { type FastifyError } from 'fastify';
import { randomUUID } from 'node:crypto';

import type { Env } from './env.js';
import { errorEnvelope } from './http-errors.js';
import { ingestionPlugin } from './ingestion/route.js';
import { createLogger } from './logger.js';
import { createIngestMetrics } from './metrics.js';

export interface AppDependencies {
  env: Env;
  db: RelayDbHandle;
  redis: Redis;
}

/**
 * Builds the Fastify instance: infrastructure endpoints (`/healthz`,
 * `/readyz`, `/metrics`) plus webhook ingestion (`POST /in/:sourceId`).
 * The rest of the management API is a follow-up feature. See
 * docs/05-API.md.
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

  return app;
}
