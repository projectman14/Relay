/**
 * @relay/core — pure domain types and deterministic business rules.
 *
 * This package must never import Fastify, Drizzle, ioredis, browser APIs,
 * or network clients. See CLAUDE.md "Architecture boundaries".
 */

export {
  CLOSED_CIRCUIT,
  DEFAULT_CIRCUIT_BREAKER_POLICY,
  evaluateCircuitCooldown,
  recordCircuitFailure,
  recordCircuitSuccess,
} from './delivery/circuit-breaker.js';
export type {
  CircuitBreakerPolicy,
  CircuitBreakerSnapshot,
  CircuitState,
} from './delivery/circuit-breaker.js';

export { classifyDeliveryResult } from './delivery/classification.js';
export type { DeliveryOutcome, DeliveryResult } from './delivery/classification.js';

export {
  InvalidCircuitTransition,
  InvalidDeliveryTransition,
  InvalidRetryPolicy,
} from './delivery/errors.js';

export { parseRetryAfter } from './delivery/retry-after.js';

export {
  applyJitter,
  computeBackoffMs,
  DEFAULT_RETRY_POLICY,
  nextRetryAt,
  validateRetryPolicy,
} from './delivery/retry-policy.js';
export type { NextRetryAtInput, RetryPolicy } from './delivery/retry-policy.js';

export type { DeliverySnapshot } from './delivery/snapshot.js';

export { isSchedulableStatus, isTerminalStatus } from './delivery/status.js';
export type { DeliveryStatus } from './delivery/status.js';

export {
  claimDelivery,
  createPendingDelivery,
  DEFAULT_LEASE_DURATION_MS,
  expireLease,
  pauseForCircuitOpen,
  recordAttemptResult,
  resumeFromPause,
} from './delivery/transitions.js';

export { generateUlid } from './ulid.js';

export {
  createDeliveryEvent,
  DELIVERY_EVENT_PROTOCOL_VERSION,
  DELIVERY_EVENT_TYPES,
  isValidDeliveryEvent,
} from './events/delivery-events.js';
export type {
  DeliveryEvent,
  DeliveryEventData,
  DeliveryEventStatus,
  DeliveryEventType,
} from './events/delivery-events.js';
