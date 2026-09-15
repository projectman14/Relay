/**
 * Per-destination admission control — ADR-005 destination isolation,
 * ADR-009 distributed destination admission coordination. Gates whether a
 * claimed delivery may actually proceed to an HTTP execution, based on
 * three independently-configured Redis-coordinated controls, checked in
 * this order (cheapest/most-likely-to-reject first, and — critically —
 * before occupying a concurrency slot, per the task's explicit ordering
 * requirement):
 *
 *   circuit admission -> rate-limit admission -> concurrency admission
 *
 * A rejection at any step aborts immediately — later steps are never
 * checked, and any resource already granted this attempt (a half-open
 * circuit probe) is released via `abortDestinationCircuitProbe` rather
 * than held for its full lease unnecessarily. None of this ever executes
 * HTTP, records an attempt, or increments `attempt_count` — see
 * `delivery-executor.ts` for how a rejection here is turned into a
 * lease release + reschedule instead.
 *
 * This module owns ONLY the destination-scoped admission decision, not
 * the delivery's PostgreSQL lease — callers (`delivery-executor.ts`)
 * decide what to do with a rejection.
 */

import type { DestinationRow, RelayDb } from '@relay/db';
import { updateDestinationCircuitState } from '@relay/db';
import {
  abortDestinationCircuitProbe,
  acquireDestinationSlot,
  admitDestinationCircuit,
  admitDestinationRateLimit,
  recordDestinationCircuitOutcome,
  releaseDestinationSlot,
  type Redis,
} from '@relay/redis';
import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';

import type { SchedulerMetrics } from '../metrics.js';

export interface DestinationAdmissionDependencies {
  db: RelayDb;
  redis: Redis;
}

export interface DestinationAdmissionOptions {
  workerId: string;
  concurrencySlotLeaseMs: number;
  rateLimitBurstMultiplier: number;
  rateLimitBucketTtlSeconds: number;
  circuitFailureThreshold: number;
  circuitCooldownMs: number;
  circuitProbeLeaseMs: number;
  circuitStateTtlSeconds: number;
  /** Bounded reschedule delay for rejections with no precise "retry at"
   * signal of their own (concurrency full). See `env.ts`'s doc comment. */
  admissionRetryDelayMs: number;

  /** Injectable for tests; default to the real `@relay/redis`/`@relay/db` implementations. */
  admitCircuitFn?: typeof admitDestinationCircuit;
  abortProbeFn?: typeof abortDestinationCircuitProbe;
  recordCircuitOutcomeFn?: typeof recordDestinationCircuitOutcome;
  admitRateLimitFn?: typeof admitDestinationRateLimit;
  acquireSlotFn?: typeof acquireDestinationSlot;
  releaseSlotFn?: typeof releaseDestinationSlot;
  mirrorCircuitStateFn?: typeof updateDestinationCircuitState;
  now?: () => Date;
  generateToken?: () => string;
}

export type AdmissionRejectionReason = 'circuit_open' | 'rate_limited' | 'concurrency_full';

export interface AdmissionGranted {
  allowed: true;
  /** Pass unchanged to `releaseDestinationAdmission` after execution. */
  concurrencyToken: string;
  circuitProbeToken: string | null;
}

export interface AdmissionRejected {
  allowed: false;
  reason: AdmissionRejectionReason;
  /** How long until this delivery should become schedulable again. */
  retryAfterMs: number;
}

export type AdmissionResult = AdmissionGranted | AdmissionRejected;

/** The subset of a destination row admission needs. */
export type AdmissionDestination = Pick<DestinationRow, 'id' | 'maxConcurrency' | 'rateLimitRps'>;

export async function checkDestinationAdmission(
  deps: DestinationAdmissionDependencies,
  logger: Logger,
  metrics: SchedulerMetrics,
  options: DestinationAdmissionOptions,
  destination: AdmissionDestination,
): Promise<AdmissionResult> {
  const admitCircuitFn = options.admitCircuitFn ?? admitDestinationCircuit;
  const abortProbeFn = options.abortProbeFn ?? abortDestinationCircuitProbe;
  const admitRateLimitFn = options.admitRateLimitFn ?? admitDestinationRateLimit;
  const acquireSlotFn = options.acquireSlotFn ?? acquireDestinationSlot;
  const now = options.now ?? (() => new Date());
  const generateToken = options.generateToken ?? randomUUID;

  const startedAt = Date.now();
  try {
    const token = `${options.workerId}:${generateToken()}`;

    const circuit = await admitCircuitFn(deps.redis, {
      destinationId: destination.id,
      now: now(),
      cooldownMs: options.circuitCooldownMs,
      probeLeaseMs: options.circuitProbeLeaseMs,
      token,
    });

    if (!circuit.allowed) {
      metrics.destinationCircuitOpenTotal.inc();
      logger.debug(
        { reason: 'circuit_open', circuitState: circuit.state },
        'destination admission rejected',
      );
      return { allowed: false, reason: 'circuit_open', retryAfterMs: circuit.retryAfterMs };
    }
    if (circuit.probeToken) {
      metrics.destinationCircuitHalfOpenTotal.inc();
      logger.info({ destinationId: destination.id }, 'half-open probe granted');
    }

    if (destination.rateLimitRps != null) {
      const rate = await admitRateLimitFn(deps.redis, {
        destinationId: destination.id,
        ratePerSecond: destination.rateLimitRps,
        burstCapacity: destination.rateLimitRps * options.rateLimitBurstMultiplier,
        now: now(),
        bucketTtlSeconds: options.rateLimitBucketTtlSeconds,
      });

      if (!rate.allowed) {
        if (circuit.probeToken) await abortProbeFn(deps.redis, destination.id, circuit.probeToken);
        metrics.destinationRateLimitRejectedTotal.inc();
        logger.debug({ reason: 'rate_limited' }, 'destination admission rejected');
        return { allowed: false, reason: 'rate_limited', retryAfterMs: rate.retryAfterMs };
      }
    }

    const acquired = await acquireSlotFn(deps.redis, {
      destinationId: destination.id,
      limit: destination.maxConcurrency,
      token,
      now: now(),
      leaseMs: options.concurrencySlotLeaseMs,
    });

    if (!acquired) {
      if (circuit.probeToken) await abortProbeFn(deps.redis, destination.id, circuit.probeToken);
      metrics.destinationConcurrencyRejectedTotal.inc();
      logger.debug({ reason: 'concurrency_full' }, 'destination admission rejected');
      return {
        allowed: false,
        reason: 'concurrency_full',
        retryAfterMs: options.admissionRetryDelayMs,
      };
    }

    metrics.destinationConcurrencyAcquireTotal.inc();
    metrics.destinationConcurrencyActive.inc();

    return { allowed: true, concurrencyToken: token, circuitProbeToken: circuit.probeToken };
  } finally {
    metrics.destinationAdmissionLatencySeconds.observe((Date.now() - startedAt) / 1000);
  }
}

export type CircuitOutcomeKind = 'success' | 'failure' | 'neutral';

/**
 * Releases everything `checkDestinationAdmission` granted, after
 * execution completed (successfully or not). Always releases the
 * concurrency slot. Records a circuit outcome unless `outcomeKind` is
 * `'neutral'` — see `delivery-executor.ts` for the classification mapping
 * (an ordinary application-level 4xx is neutral: it proves the
 * destination is reachable and responding, but docs/04-DELIVERY-ENGINE.md's
 * circuit-breaker semantics react to destination/system failures, not
 * application-level rejections).
 */
export async function releaseDestinationAdmission(
  deps: DestinationAdmissionDependencies,
  logger: Logger,
  metrics: SchedulerMetrics,
  options: DestinationAdmissionOptions,
  destinationId: string,
  admission: AdmissionGranted,
  outcomeKind: CircuitOutcomeKind,
): Promise<void> {
  const releaseSlotFn = options.releaseSlotFn ?? releaseDestinationSlot;
  const recordCircuitOutcomeFn = options.recordCircuitOutcomeFn ?? recordDestinationCircuitOutcome;
  const mirrorCircuitStateFn = options.mirrorCircuitStateFn ?? updateDestinationCircuitState;
  const now = options.now ?? (() => new Date());

  try {
    await releaseSlotFn(deps.redis, destinationId, admission.concurrencyToken);
  } finally {
    metrics.destinationConcurrencyActive.dec();
  }

  if (outcomeKind === 'neutral') return;

  const result = await recordCircuitOutcomeFn(deps.redis, {
    destinationId,
    now: now(),
    success: outcomeKind === 'success',
    failureThreshold: options.circuitFailureThreshold,
    probeToken: admission.circuitProbeToken,
    stateTtlSeconds: options.circuitStateTtlSeconds,
  });

  if (result.transition) {
    metrics.destinationCircuitTransitionsTotal.labels(result.transition).inc();
    logger.info(
      { destinationId, transition: result.transition, state: result.state },
      'circuit transitioned',
    );

    try {
      await mirrorCircuitStateFn(deps.db, {
        destinationId,
        state: result.state,
        openedAt: result.state === 'open' ? now() : null,
      });
    } catch (error) {
      // Best-effort inspection mirror only — see `updateDestinationCircuitState`'s
      // doc comment. Never affects admission correctness.
      logger.warn({ err: error, destinationId }, 'failed to mirror circuit state to PostgreSQL');
    }
  }
}
