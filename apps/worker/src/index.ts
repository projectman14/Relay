import { closeDb, createDb } from '@relay/db';
import { connectRedis, createRedisClient, disconnectRedis } from '@relay/redis';

import { loadEnv } from './env.js';
import { createLogger } from './logger.js';
import { Worker } from './worker.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger(env);

  const dbHandle = createDb({ url: env.DATABASE_URL });
  const redis = createRedisClient({ url: env.REDIS_URL });
  await connectRedis(redis);

  const worker = new Worker({ db: dbHandle, redis, logger });
  worker.start();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info({ signal }, 'shutting down');
    try {
      worker.stop();
      disconnectRedis(redis);
      await closeDb(dbHandle);
      logger.info('shutdown complete');
      process.exit(0);
    } catch (error) {
      logger.error({ error }, 'error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((error: unknown) => {
  console.error('Fatal error starting worker:', error);
  process.exit(1);
});
