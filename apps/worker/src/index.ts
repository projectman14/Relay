import { closeDb, createDb } from '@relay/db';
import { connectRedis, createRedisClient, disconnectRedis } from '@relay/redis';

import { loadEnv } from './env.js';
import { createLogger } from './logger.js';
import { createSchedulerMetrics } from './metrics.js';
import { startMetricsServer, stopMetricsServer } from './metrics-server.js';
import { ReconciliationLoop } from './reconciliation/reconciliation-loop.js';
import { Worker } from './worker.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger(env);

  const dbHandle = createDb({ url: env.DATABASE_URL });
  const redis = createRedisClient({ url: env.REDIS_URL });
  await connectRedis(redis);

  const worker = new Worker({ db: dbHandle, redis, logger });
  worker.start();

  const metrics = createSchedulerMetrics();
  const metricsServer = startMetricsServer(metrics.registry, env.METRICS_PORT);
  logger.info({ port: env.METRICS_PORT }, 'metrics server listening');

  const reconciliationLoop = new ReconciliationLoop({ db: dbHandle.db, redis }, logger, metrics, {
    intervalMs: env.RECONCILIATION_INTERVAL_MS,
    horizonMs: env.RECONCILIATION_HORIZON_MS,
    batchSize: env.RECONCILIATION_BATCH_SIZE,
    maxBatchesPerRun: env.RECONCILIATION_MAX_BATCHES_PER_RUN,
  });
  reconciliationLoop.start();
  logger.info(
    {
      intervalMs: env.RECONCILIATION_INTERVAL_MS,
      horizonMs: env.RECONCILIATION_HORIZON_MS,
    },
    'reconciliation loop started',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info({ signal }, 'shutting down');
    try {
      reconciliationLoop.stop();
      worker.stop();
      await stopMetricsServer(metricsServer);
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
