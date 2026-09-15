/**
 * @relay/redis — Redis client, Lua scripts, scheduling, distributed
 * coordination.
 *
 * Scheduling primitives (docs/04-DELIVERY-ENGINE.md "Scheduler", ADR-002)
 * are implemented. Distributed concurrency/rate-limit primitives and
 * pub/sub are a follow-up feature.
 */

export type { Redis, RedisOptions } from 'ioredis';
export { connectRedis, createRedisClient, disconnectRedis, pingRedis } from './client.js';
export type { RelayRedisConfig } from './client.js';

export { SCHEDULED_DELIVERIES_KEY } from './keys.js';

export {
  claimReadyDeliveries,
  getOldestScheduledAt,
  getReadyCount,
  getScheduledCount,
  peekReadyDeliveryIds,
  scheduleDelivery,
  scheduleDeliveries,
  unscheduleDelivery,
} from './scheduler.js';
