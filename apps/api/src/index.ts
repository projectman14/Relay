import { closeDb, createDb } from '@relay/db';
import { connectRedis, createRedisClient, disconnectRedis } from '@relay/redis';

import { buildApp } from './app.js';
import { loadEnv } from './env.js';

async function main(): Promise<void> {
  const env = loadEnv();

  const dbHandle = createDb({ url: env.DATABASE_URL });
  const redis = createRedisClient({ url: env.REDIS_URL });
  await connectRedis(redis);

  const app = await buildApp({ env, db: dbHandle, redis });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    app.log.info({ signal }, 'shutting down');
    try {
      await app.close(); // stops accepting new work, drains in-flight requests
      disconnectRedis(redis);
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
