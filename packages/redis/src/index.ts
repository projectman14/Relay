/**
 * @relay/redis — Redis client, Lua scripts, scheduling, distributed
 * coordination.
 *
 * Scheduling primitives and Lua scripts are a follow-up feature; this
 * package currently only establishes client connection lifecycle. Redis
 * state here must remain reconstructable from PostgreSQL (ADR-002).
 */

export type { Redis, RedisOptions } from 'ioredis';
export { connectRedis, createRedisClient, disconnectRedis, pingRedis } from './client.js';
export type { RelayRedisConfig } from './client.js';
