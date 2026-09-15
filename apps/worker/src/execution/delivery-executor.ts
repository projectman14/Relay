/**
 * Outbound HTTP delivery execution — the real implementation of the
 * `ExecuteClaimedDelivery` contract `claim-loop.ts` hands a successfully
 * claimed delivery to, replacing PR #6's no-op placeholder.
 *
 *   load event + destination
 *     -> construct HTTP request
 *     -> send with bounded timeouts
 *     -> classify the result (`@relay/core`, never duplicated here)
 *     -> atomically commit the attempt + delivery outcome, conditioned on
 *        still owning the lease
 *     -> best-effort schedule a retry into Redis (never part of the
 *        correctness-critical commit — see below)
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
 */

import {
  classifyDeliveryResult,
  DEFAULT_RETRY_POLICY,
  parseRetryAfter,
  recordAttemptResult,
  type DeliveryResult,
  type DeliverySnapshot,
  type RetryPolicy,
} from '@relay/core';
import {
  loadDeliveryExecutionContext,
  recordAttemptOutcome,
  type DeliveryExecutionContext,
  type DeliveryRow,
  type RelayDb,
} from '@relay/db';
import { scheduleDelivery, type Redis } from '@relay/redis';
import type { Logger } from 'pino';

import type { ExecuteClaimedDelivery } from '../claim/execution-placeholder.js';
import type { SchedulerMetrics } from '../metrics.js';
import { buildOutboundHeaders } from './header-filter.js';
import { sendHttpRequest, type HttpExecutionResult } from './http-client.js';

export interface DeliveryExecutorDependencies {
  db: RelayDb;
  redis: Redis;
}

export interface DeliveryExecutorOptions {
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
  random?: () => number;
  now?: () => Date;
}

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
  const now = options.now ?? (() => new Date());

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

    const attemptNumber = delivery.attemptCount + 1;
    const startedAt = now();
    const requestHeaders = buildOutboundHeaders({
      eventHeaders: context.event.headers,
      contentType: context.event.contentType,
      deliveryId: delivery.id,
      eventId: context.event.id,
      attemptNumber,
    });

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
        newStatus: newSnapshot.status as 'succeeded' | 'failed' | 'pending' | 'dead',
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
