import { closeDb, createDb } from '@relay/db';
import { connectRedis, createRedisClient, disconnectRedis } from '@relay/redis';

import { ClaimLoop } from './claim/claim-loop.js';
import { loadEnv } from './env.js';
import { createDeliveryExecutor } from './execution/delivery-executor.js';
import { createLogger } from './logger.js';
import { createSchedulerMetrics } from './metrics.js';
import { startMetricsServer, stopMetricsServer } from './metrics-server.js';
import { ReconciliationLoop } from './reconciliation/reconciliation-loop.js';
import { LeaseReaperLoop } from './reaper/lease-reaper-loop.js';
import { generateWorkerId } from './worker-id.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger(env);
  const workerId = generateWorkerId();

  const dbHandle = createDb({ url: env.DATABASE_URL });
  const redis = createRedisClient({ url: env.REDIS_URL });
  await connectRedis(redis);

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
    { intervalMs: env.RECONCILIATION_INTERVAL_MS, horizonMs: env.RECONCILIATION_HORIZON_MS },
    'reconciliation loop started',
  );

  const leaseReaperLoop = new LeaseReaperLoop({ db: dbHandle.db }, logger, metrics, {
    intervalMs: env.LEASE_REAPER_INTERVAL_MS,
    batchSize: env.LEASE_REAPER_BATCH_SIZE,
  });
  leaseReaperLoop.start();
  logger.info({ intervalMs: env.LEASE_REAPER_INTERVAL_MS }, 'lease reaper started');

  const executeDelivery = createDeliveryExecutor({ db: dbHandle.db, redis }, logger, metrics, {
    workerId,
    responseTimeoutMs: env.HTTP_RESPONSE_TIMEOUT_MS,
    totalTimeoutMs: env.HTTP_TOTAL_TIMEOUT_MS,
    maxResponseBodyBytes: env.HTTP_MAX_RESPONSE_BODY_BYTES,
    concurrencySlotLeaseMs: env.DESTINATION_CONCURRENCY_SLOT_LEASE_MS,
    rateLimitBurstMultiplier: env.RATE_LIMIT_BURST_MULTIPLIER,
    rateLimitBucketTtlSeconds: env.RATE_LIMIT_BUCKET_TTL_SECONDS,
    circuitFailureThreshold: env.CIRCUIT_FAILURE_THRESHOLD,
    circuitCooldownMs: env.CIRCUIT_COOLDOWN_MS,
    circuitProbeLeaseMs: env.CIRCUIT_PROBE_LEASE_MS,
    circuitStateTtlSeconds: env.CIRCUIT_STATE_TTL_SECONDS,
    admissionRetryDelayMs: env.DESTINATION_ADMISSION_RETRY_DELAY_MS,
  });

  const claimLoop = new ClaimLoop({ db: dbHandle.db, redis }, logger, metrics, {
    workerId,
    intervalMs: env.CLAIM_INTERVAL_MS,
    batchSize: env.CLAIM_BATCH_SIZE,
    leaseDurationMs: env.LEASE_DURATION_MS,
    renewalIntervalMs: env.LEASE_RENEWAL_INTERVAL_MS,
    execute: executeDelivery,
  });
  claimLoop.start();
  logger.info(
    { workerId, intervalMs: env.CLAIM_INTERVAL_MS, leaseDurationMs: env.LEASE_DURATION_MS },
    'claim loop started',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info({ signal }, 'shutting down');
    try {
      claimLoop.stop(); // stops claiming; stops all active lease renewals
      leaseReaperLoop.stop();
      reconciliationLoop.stop();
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
