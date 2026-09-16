import { closeDb, createDb } from '@relay/db';
import { connectRedis, createRedisClient, disconnectRedis } from '@relay/redis';

import { buildApp } from './app.js';
import { loadEnv } from './env.js';

async function main(): Promise<void> {
  const env = loadEnv();

  const dbHandle = createDb({ url: env.DATABASE_URL });
  const redis = createRedisClient({ url: env.REDIS_URL });
  await connectRedis(redis);

  // A second, dedicated Redis connection used only for the WebSocket
  // broadcaster's SUBSCRIBE (ADR-012) — never shared with `redis` above,
  // which keeps running ordinary commands (rate limiting, scheduling
  // mirror) throughout this process's lifetime.
  const wsRedisSubscriber = createRedisClient({ url: env.REDIS_URL });
  await connectRedis(wsRedisSubscriber);

  const app = await buildApp({ env, db: dbHandle, redis, wsRedisSubscriber });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    app.log.info({ signal }, 'shutting down');
    try {
      await app.close(); // stops accepting new work, drains in-flight requests, closes WS connections
      disconnectRedis(redis);
      disconnectRedis(wsRedisSubscriber);
      await closeDb(dbHandle);
      app.log.info('shutdown complete');
      process.exit(0);
    } catch (error) {
      app.log.error({ error }, 'error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ host: env.API_HOST, port: env.API_PORT });
}

main().catch((error: unknown) => {
  console.error('Fatal error starting API:', error);
  process.exit(1);
});
