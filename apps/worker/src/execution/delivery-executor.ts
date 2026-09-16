/**
 * Outbound HTTP delivery execution — the real implementation of the
 * `ExecuteClaimedDelivery` contract `claim-loop.ts` hands a successfully
 * claimed delivery to, replacing PR #6's no-op placeholder.
 *
 *   load event + destination
 *     -> destination admission (circuit -> rate-limit -> concurrency)
 *     -> construct HTTP request
 *     -> send with bounded timeouts
 *     -> classify the result (`@relay/core`, never duplicated here)
 *     -> atomically commit the attempt + delivery outcome, conditioned on
 *        still owning the lease
 *     -> release the concurrency slot + update the circuit
 *     -> best-effort schedule a retry into Redis (never part of the
 *        correctness-critical commit — see below)
 *
 * ## Destination admission (ADR-005, ADR-009)
 *
 * Before any HTTP request, `checkDestinationAdmission`
 * (`destination-admission.ts`) gates on the destination's circuit
 * breaker, rate limit, and concurrency budget — in that order, so a
 * rate-limited or circuit-open destination is rejected before a
 * concurrency slot is ever occupied (never "reserve capacity, then wait
 * to use it"). A rejection here is NOT an HTTP failure: no attempt row,
 * no `attempt_count` increment, no circuit-breaker signal. The worker
 * must not hold the PostgreSQL lease while waiting for capacity — a
 * rejection immediately releases the lease via `releaseDeliveryLease`
 * (the same ownership-aware conditional UPDATE as every other lease
 * operation) with a `next_attempt_at` appropriate to the rejection reason
 * (the rate limiter's exact computed delay; the circuit's cooldown
 * remaining; or a short bounded constant for "concurrency full", which
 * has no equivalently precise signal) and reschedules it — never a hot
 * loop, and another worker (or this one, later) picks it up normally.
 *
 * If the admission check itself fails (Redis unavailable), this fails
 * *closed* for the relevant control — the delivery is treated as
 * rejected and rescheduled with a bounded delay, exactly like a real
 * rejection, rather than either crashing the tick or silently allowing
 * unmetered/unbounded traffic through. See docs/04-DELIVERY-ENGINE.md
 * "Redis failure policy" note and `destination-admission.ts`.
 *
 * ## Lease ownership during execution
 *
 * `ClaimLoop` already runs an independent `LeaseRenewalLoop` for the
 * entire duration `execute()` is in flight, so the lease is kept alive
 * across a normal-latency HTTP call without this module doing anything
 * extra. What this module is responsible for is not *trusting* that: the
 * final commit (`recordAttemptOutcome`) re-checks ownership atomically at
 * commit time via PostgreSQL's conditional UPDATE, exactly like every
 * other lease operation in this codebase (`packages/db/src/queries/leases.ts`).
 * A `LeaseRenewalLoop.ownsLease === true` at the moment `execute()` was
 * called proves nothing about the moment the HTTP response actually
 * arrives — only the atomic conditional UPDATE at commit time does. See
 * `recordAttemptOutcome`'s doc comment for the full race and how the
 * `attempts_delivery_attempt_number_unique` constraint backstops it.
 *
 * ## At-least-once, not exactly-once
 *
 * If this worker crashes after the destination has already received the
 * HTTP request but before `recordAttemptOutcome` commits, no attempt row
 * exists and `attempt_count` is unchanged — from PostgreSQL's perspective
 * no attempt happened. The delivery's lease eventually expires, the
 * reaper recovers it to `pending`, and it becomes eligible for another
 * worker to execute again. The destination may therefore receive the
 * same webhook twice. This is expected and documented at the
 * architecture level (docs/04-DELIVERY-ENGINE.md "Important crash
 * window", ADR-003) — this module does not attempt to prevent it.
 *
 * ## Redis scheduling is best-effort
 *
 * A retryable failure's `next_attempt_at` is always committed to
 * PostgreSQL first (inside the same transaction as the attempt). Only
 * after that commits does this module attempt to mirror it into Redis
 * (`scheduleDelivery`). If that call fails (Redis down, network blip),
 * the error is logged and swallowed, never re-thrown into the correctness
 * path — the delivery is already durably `pending` with a correct
 * `next_attempt_at` in PostgreSQL, and reconciliation
 * (`apps/worker/src/reconciliation/`) picks up any delivery missing from
 * Redis on its own schedule. Redis is never part of the
 * correctness-critical outcome transaction (docs/04-DELIVERY-ENGINE.md
 * "Important crash window" / ADR-002).
 *
 * ## WebSocket live-event publication (ADR-012)
 *
 * This module is the centralized publication boundary for every
 * WebSocket delivery-lifecycle event this worker ever emits:
 * `delivery.in_flight` (published right here, after `loadContextFn`
 * succeeds — the claim itself already committed in `claim-loop.ts`
 * before `execute()` was ever called, so this is always "after the DB
 * state change succeeded," never before), `delivery.pending` (both on a
 * retryable-failure retry AND on an admission-rejection reschedule —
 * both are genuine `in_flight -> pending` transitions), and
 * `delivery.succeeded` / `delivery.failed` / `delivery.dead` (after
 * `recordOutcomeFn` commits AND `ownershipRetained` is true — never
 * published for an attempt whose delivery-state UPDATE didn't actually
 * apply). Every publish is fire-and-forget (`void
 * publishWorkerDeliveryEvent(...)`, never `await`ed) — unlike the
 * `scheduleDeliveryFn` calls in this file, which ARE awaited (their
 * failure still only logs and never rethrows, but the delivery pipeline
 * genuinely benefits from Redis scheduling landing before this function
 * returns). A WebSocket notification has no such benefit, and awaiting
 * it would mean a slow/unreachable Redis directly adds latency to
 * outbound delivery execution — exactly what this architecture must
 * never allow (see the "Redis unavailability... does not corrupt
 * delivery state" test, which timed out during development until this
 * call became fire-and-forget).
 */

import {
  classifyDeliveryResult,
  createDeliveryEvent,
  DEFAULT_RETRY_POLICY,
  parseRetryAfter,
  recordAttemptResult,
  type DeliveryEventStatus,
  type DeliveryEventType,
  type DeliveryResult,
  type DeliverySnapshot,
  type RetryPolicy,
} from '@relay/core';
import {
  loadDeliveryExecutionContext,
  recordAttemptOutcome,
  releaseDeliveryLease,
  type DeliveryExecutionContext,
  type DeliveryRow,
  type RelayDb,
} from '@relay/db';
import { publishDeliveryEvent, scheduleDelivery, type Redis } from '@relay/redis';
import type { Logger } from 'pino';

import type { ExecuteClaimedDelivery } from '../claim/execution-placeholder.js';
import type { SchedulerMetrics } from '../metrics.js';
import {
  checkDestinationAdmission,
  releaseDestinationAdmission,
  type AdmissionRejectionReason,
  type CircuitOutcomeKind,
  type DestinationAdmissionOptions,
} from './destination-admission.js';
import { buildOutboundHeaders } from './header-filter.js';
import { sendHttpRequest, type HttpExecutionResult } from './http-client.js';

export interface DeliveryExecutorDependencies {
  db: RelayDb;
  redis: Redis;
}

export type DeliveryExecutorOptions = {
  responseTimeoutMs: number;
  totalTimeoutMs: number;
  maxResponseBodyBytes: number;
  retryPolicy?: RetryPolicy;
  workerId: string;

  /** Injectable for tests; defaults to the real implementations. */
  loadContextFn?: typeof loadDeliveryExecutionContext;
  sendRequestFn?: typeof sendHttpRequest;
  recordOutcomeFn?: typeof recordAttemptOutcome;
  scheduleDeliveryFn?: typeof scheduleDelivery;
  releaseLeaseFn?: typeof releaseDeliveryLease;
  checkAdmissionFn?: typeof checkDestinationAdmission;
  releaseAdmissionFn?: typeof releaseDestinationAdmission;
  random?: () => number;
  now?: () => Date;
} & Omit<DestinationAdmissionOptions, 'workerId' | 'now'>;

function toDeliveryResult(result: HttpExecutionResult): DeliveryResult {
  switch (result.kind) {
    case 'response':
      return { kind: 'http_response', statusCode: result.statusCode };
    case 'timeout':
      return { kind: 'timeout' };
    case 'network_error':
      return { kind: 'network_error' };
  }
}

function toAttemptError(result: HttpExecutionResult): string | null {
  switch (result.kind) {
    case 'response':
      return null;
    case 'timeout':
    case 'network_error':
      return result.message;
  }
}

/** Postgres unique_violation — see `recordAttemptOutcome`'s doc comment
 * for the race this guards against (two workers computing the same "next"
 * attempt number after a lease was lost and recovered mid-flight). */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}

function toCircuitOutcomeKind(
  outcomeKind: 'success' | 'terminal_failure' | 'retryable_failure',
): CircuitOutcomeKind {
  switch (outcomeKind) {
    case 'success':
      return 'success';
    case 'retryable_failure':
      return 'failure';
    case 'terminal_failure':
      // An ordinary application-level 4xx: the destination is reachable
      // and responding, just rejecting this payload. Not a
      // destination/system failure, so it neither strengthens nor
      // weakens the circuit — see module doc.
      return 'neutral';
  }
}

const REJECTION_LOG_REASON: Record<AdmissionRejectionReason, string> = {
  circuit_open: 'destination circuit is open',
  rate_limited: 'destination rate limit exceeded',
  concurrency_full: 'destination concurrency limit reached',
};

/** Best-effort WebSocket publish (ADR-012) — see module doc "WebSocket
 * live-event publication". Never rethrown; the same try/catch + log
 * posture as this file's `scheduleDeliveryFn` calls. */
async function publishWorkerDeliveryEvent(
  redis: Redis,
  logger: Logger,
  metrics: SchedulerMetrics,
  projectId: string,
  type: DeliveryEventType,
  data: {
    id: string;
    eventId: string;
    sourceId: string;
    destinationId: string;
    status: DeliveryEventStatus;
    attemptCount: number;
  },
): Promise<void> {
  try {
    await publishDeliveryEvent(redis, {
      projectId,
      event: createDeliveryEvent(type, data, new Date()),
    });
    metrics.websocketEventsPublishedTotal.inc();
  } catch (error) {
    metrics.websocketPublishFailuresTotal.inc();
    logger.warn(
      { err: error, deliveryId: data.id, eventType: type },
      'failed to publish websocket delivery event — delivery state is unaffected, clients may miss this notification',
    );
  }
}

export function createDeliveryExecutor(
  deps: DeliveryExecutorDependencies,
  logger: Logger,
  metrics: SchedulerMetrics,
  options: DeliveryExecutorOptions,
): ExecuteClaimedDelivery {
  const retryPolicy = options.retryPolicy ?? DEFAULT_RETRY_POLICY;
  const loadContextFn = options.loadContextFn ?? loadDeliveryExecutionContext;
  const sendRequestFn = options.sendRequestFn ?? sendHttpRequest;
  const recordOutcomeFn = options.recordOutcomeFn ?? recordAttemptOutcome;
  const scheduleDeliveryFn = options.scheduleDeliveryFn ?? scheduleDelivery;
  const releaseLeaseFn = options.releaseLeaseFn ?? releaseDeliveryLease;
  const checkAdmissionFn = options.checkAdmissionFn ?? checkDestinationAdmission;
  const releaseAdmissionFn = options.releaseAdmissionFn ?? releaseDestinationAdmission;
  const now = options.now ?? (() => new Date());

  const admissionOptions: DestinationAdmissionOptions = {
    ...options,
    workerId: options.workerId,
    now,
  };

  async function rescheduleAfterRejection(
    delivery: DeliveryRow,
    projectId: string,
    sourceId: string,
    retryAfterMs: number,
    logFields: Record<string, unknown>,
  ): Promise<void> {
    const nextAttemptAt = new Date(now().getTime() + Math.max(0, retryAfterMs));
    let released: boolean;
    try {
      released = await releaseLeaseFn(deps.db, {
        deliveryId: delivery.id,
        workerId: options.workerId,
        nextAttemptAt,
      });
    } catch (error) {
      logger.error(
        { err: error, deliveryId: delivery.id, ...logFields },
        'failed to release lease after admission rejection',
      );
      return;
    }

    if (!released) {
      // Lease already lost (expired + recovered/reclaimed) — whoever
      // owns it now is responsible; nothing more to do here.
      logger.debug(
        { deliveryId: delivery.id, ...logFields },
        'lease already released by the time admission rejection was processed',
      );
      return;
    }

    try {
      await scheduleDeliveryFn(deps.redis, delivery.id, nextAttemptAt);
    } catch (error) {
      // Best-effort — see module doc "Redis scheduling is best-effort".
      logger.warn(
        { err: error, deliveryId: delivery.id, ...logFields },
        'failed to mirror admission-rejection reschedule into Redis — reconciliation will recover it',
      );
    }

    void publishWorkerDeliveryEvent(deps.redis, logger, metrics, projectId, 'delivery.pending', {
      id: delivery.id,
      eventId: delivery.eventId,
      sourceId,
      destinationId: delivery.destinationId,
      status: 'pending',
      attemptCount: delivery.attemptCount,
    });
  }

  return async function execute(delivery: DeliveryRow): Promise<void> {
    const context = await loadContextFn(deps.db, delivery.id);
    if (!context) {
      // Should not happen for a delivery this worker just claimed — the
      // event/destination it references are `ON DELETE RESTRICT`. Nothing
      // to execute; leave the lease to expire and the reaper to recover
      // it, rather than guessing at an outcome.
      logger.error({ deliveryId: delivery.id }, 'claimed delivery has no execution context');
      return;
    }

    // The authoritative PENDING -> IN_FLIGHT claim already committed in
    // `claim-loop.ts` before `execute()` was ever invoked — this is
    // always "after the DB state change succeeded" (module doc "WebSocket
    // live-event publication").
    void publishWorkerDeliveryEvent(
      deps.redis,
      logger,
      metrics,
      context.destination.projectId,
      'delivery.in_flight',
      {
        id: delivery.id,
        eventId: delivery.eventId,
        sourceId: context.event.sourceId,
        destinationId: delivery.destinationId,
        status: 'in_flight',
        attemptCount: delivery.attemptCount,
      },
    );

    let admission;
    try {
      admission = await checkAdmissionFn(
        deps,
        logger,
        metrics,
        admissionOptions,
        context.destination,
      );
    } catch (error) {
      // Redis unavailable — fail closed rather than execute unmetered.
      logger.error(
        { err: error, deliveryId: delivery.id },
        'destination admission check failed — failing closed and rescheduling',
      );
      await rescheduleAfterRejection(
        delivery,
        context.destination.projectId,
        context.event.sourceId,
        admissionOptions.admissionRetryDelayMs,
        { reason: 'admission_check_error' },
      );
      return;
    }

    if (!admission.allowed) {
      logger.debug(
        { deliveryId: delivery.id, reason: admission.reason },
        REJECTION_LOG_REASON[admission.reason],
      );
      await rescheduleAfterRejection(
        delivery,
        context.destination.projectId,
        context.event.sourceId,
        admission.retryAfterMs,
        {
          reason: admission.reason,
        },
      );
      return;
    }

    const attemptNumber = delivery.attemptCount + 1;
    const startedAt = now();
    const requestHeaders = buildOutboundHeaders({
      eventHeaders: context.event.headers,
      contentType: context.event.contentType,
      deliveryId: delivery.id,
      eventId: context.event.id,
      attemptNumber,
    });

    let circuitOutcomeKind: CircuitOutcomeKind = 'neutral';
    try {
      const httpResult = await sendRequestFn({
        url: context.destination.url,
        method: 'POST',
        headers: requestHeaders,
        body: context.event.body,
        responseTimeoutMs: options.responseTimeoutMs,
        totalTimeoutMs: options.totalTimeoutMs,
        maxResponseBodyBytes: options.maxResponseBodyBytes,
      });

      metrics.deliveryAttemptsTotal.inc();
      if (httpResult.kind === 'timeout') {
        metrics.deliveryTimeoutsTotal.labels(httpResult.phase).inc();
      }

      const outcome = classifyDeliveryResult(toDeliveryResult(httpResult));
      circuitOutcomeKind = toCircuitOutcomeKind(outcome.kind);
      metrics.deliveryDurationSeconds.labels(outcome.kind).observe(httpResult.durationMs / 1000);

      const snapshot: DeliverySnapshot = {
        status: 'in_flight',
        attemptCount: delivery.attemptCount,
        nextAttemptAt: delivery.nextAttemptAt,
        leaseExpiresAt: delivery.leaseExpiresAt,
        leaseOwner: delivery.leaseOwner,
        completedAt: delivery.completedAt,
      };

      const retryAfterMs =
        httpResult.kind === 'response'
          ? parseRetryAfter(
              httpResult.headers['retry-after'] ?? null,
              now(),
              retryPolicy.maxRetryAfterMs,
            )
          : null;

      const newSnapshot = recordAttemptResult(snapshot, {
        outcome,
        now: now(),
        retryPolicy,
        retryAfterMs,
        random: options.random,
      });

      // `recordAttemptResult` only ever produces one of these four
      // statuses from an `in_flight` snapshot for a classified HTTP
      // outcome (never 'paused', which is a distinct circuit-open
      // transition this module never applies) — narrowed once here for
      // both the DB write below and the WebSocket event after it.
      const newTerminalOrPendingStatus = newSnapshot.status as
        'succeeded' | 'failed' | 'pending' | 'dead';

      let result;
      try {
        result = await recordOutcomeFn(deps.db, {
          deliveryId: delivery.id,
          workerId: options.workerId,
          attemptNumber,
          attemptStartedAt: startedAt,
          durationMs: httpResult.durationMs,
          statusCode: httpResult.kind === 'response' ? httpResult.statusCode : null,
          responseHeaders: httpResult.kind === 'response' ? httpResult.headers : null,
          responseBody: httpResult.kind === 'response' ? httpResult.body : null,
          responseBodyTruncated: httpResult.kind === 'response' ? httpResult.bodyTruncated : false,
          error: toAttemptError(httpResult),
          newStatus: newTerminalOrPendingStatus,
          newAttemptCount: newSnapshot.attemptCount,
          newNextAttemptAt: newSnapshot.nextAttemptAt,
          newCompletedAt: newSnapshot.completedAt,
        });
      } catch (error) {
        if (isUniqueViolation(error)) {
          metrics.deliveryLeaseLostTotal.inc();
          logger.warn(
            { deliveryId: delivery.id, attemptNumber },
            "attempt commit lost a race with another worker for this attempt number — discarding this execution's result",
          );
          return;
        }
        throw error;
      }

      if (!result.ownershipRetained) {
        metrics.deliveryLeaseLostTotal.inc();
        logger.warn(
          { deliveryId: delivery.id, attemptNumber, outcome: outcome.kind },
          'lease no longer owned when attempt completed — attempt recorded, delivery outcome not applied',
        );
        return;
      }

      recordOutcomeMetrics(metrics, outcome.kind, newSnapshot.status);

      // newSnapshot.status is never 'in_flight' here (every classified
      // outcome moves the delivery away from in_flight) — succeeded,
      // failed, dead, or pending (a retry), each a real committed
      // transition (module doc "WebSocket live-event publication").
      void publishWorkerDeliveryEvent(
        deps.redis,
        logger,
        metrics,
        context.destination.projectId,
        `delivery.${newTerminalOrPendingStatus}`,
        {
          id: delivery.id,
          eventId: delivery.eventId,
          sourceId: context.event.sourceId,
          destinationId: delivery.destinationId,
          status: newTerminalOrPendingStatus,
          attemptCount: newSnapshot.attemptCount,
        },
      );

      if (newSnapshot.status === 'pending' && newSnapshot.nextAttemptAt) {
        try {
          await scheduleDeliveryFn(deps.redis, delivery.id, newSnapshot.nextAttemptAt);
        } catch (error) {
          // Best-effort — see module doc "Redis scheduling is best-effort".
          // PostgreSQL already holds the authoritative, correct
          // next_attempt_at; reconciliation recovers a missing Redis entry.
          logger.warn(
            { err: error, deliveryId: delivery.id },
            'failed to mirror scheduled retry into Redis — reconciliation will recover it',
          );
        }
      }
    } finally {
      // Always releases the concurrency slot, regardless of outcome or
      // any error above — a leaked slot would otherwise only recover via
      // its lease TTL (see `destination-concurrency.ts`).
      await releaseAdmissionFn(
        deps,
        logger,
        metrics,
        admissionOptions,
        context.destination.id,
        admission,
        circuitOutcomeKind,
      );
    }
  };
}

function recordOutcomeMetrics(
  metrics: SchedulerMetrics,
  outcomeKind: 'success' | 'terminal_failure' | 'retryable_failure',
  newStatus: DeliverySnapshot['status'],
): void {
  if (outcomeKind === 'retryable_failure' && newStatus === 'pending') {
    metrics.deliveryRetriesTotal.inc();
  }

  if (newStatus === 'succeeded' || newStatus === 'failed' || newStatus === 'dead') {
    metrics.deliveriesTotal.labels(newStatus).inc();
  }

  if (newStatus === 'failed') {
    metrics.deliveryFailuresTotal.labels('terminal').inc();
  } else if (newStatus === 'dead') {
    metrics.deliveryFailuresTotal.labels('exhausted').inc();
  }
}

export type { DeliveryExecutionContext };
