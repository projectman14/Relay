import sensible from '@fastify/sensible';
import type { RelayDbHandle } from '@relay/db';
import { pingDb } from '@relay/db';
import type { Redis } from '@relay/redis';
import { pingRedis } from '@relay/redis';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';

import type { Env } from './env.js';
import { createLogger } from './logger.js';

export interface AppDependencies {
  env: Env;
  db: RelayDbHandle;
  redis: Redis;
}

/**
 * Builds the Fastify instance. Only infrastructure endpoints (`/healthz`,
 * `/readyz`) are wired up here — business routes (ingestion, management
 * API) are a follow-up feature. See docs/05-API.md.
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
    bodyLimit: 1024 * 1024, // 1 MiB default; ingestion route will set an explicit,
    // provider-appropriate limit when it is implemented (see docs/06-SECURITY.md).
  });

  await app.register(sensible);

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

  return app;
}
