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

export {
  authRateLimitKey,
  DELIVERY_EVENTS_CHANNEL,
  destinationCircuitKey,
  destinationCircuitProbeKey,
  destinationConcurrencyKey,
  destinationRateLimitKey,
  SCHEDULED_DELIVERIES_KEY,
} from './keys.js';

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

export {
  acquireDestinationSlot,
  getDestinationSlotCount,
  releaseDestinationSlot,
} from './destination-concurrency.js';
export type { AcquireDestinationSlotInput } from './destination-concurrency.js';

export { admitDestinationRateLimit } from './destination-rate-limiter.js';
export type {
  AdmitDestinationRateLimitInput,
  RateLimitAdmission,
} from './destination-rate-limiter.js';

export { admitAuthRateLimit } from './auth-rate-limiter.js';
export type { AdmitAuthRateLimitInput } from './auth-rate-limiter.js';

export {
  abortDestinationCircuitProbe,
  admitDestinationCircuit,
  getDestinationCircuitState,
  recordDestinationCircuitOutcome,
} from './destination-circuit.js';
export type {
  AdmitDestinationCircuitInput,
  CircuitAdmission,
  CircuitTransition,
  CoordinatedCircuitState,
  RecordCircuitOutcomeResult,
  RecordDestinationCircuitOutcomeInput,
} from './destination-circuit.js';

export { publishDeliveryEvent } from './event-publisher.js';
export type { DeliveryEventEnvelope } from './event-publisher.js';

export { subscribeToDeliveryEvents, unsubscribeFromDeliveryEvents } from './event-subscriber.js';
export type { DeliveryEventListener, DeliveryEventParseErrorListener } from './event-subscriber.js';
