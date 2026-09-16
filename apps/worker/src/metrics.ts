/**
 * Prometheus metrics for the scheduling/reconciliation/claim/lease layer.
 *
 * The scheduler/lease names — `relay_scheduler_ready_deliveries`,
 * `relay_scheduler_lag_seconds`, `relay_scheduler_claims_total`,
 * `relay_lease_expirations_total`, `relay_lease_recoveries_total` — match
 * docs/08-OBSERVABILITY.md "Metrics" > "Scheduler/leases" exactly. The
 * previous PR (Redis scheduler) deliberately left the latter three
 * unregistered since nothing called the underlying operations yet; this
 * PR's claim loop, lease renewal, and reaper now do, so they're wired up
 * for real:
 *   - `relay_scheduler_claims_total` — candidate delivery IDs received
 *     from Redis's `claimReadyDeliveries` (the *coordination* claim, not
 *     the authoritative one).
 *   - `relay_lease_expirations_total` — incremented when an owning
 *     worker's own renewal attempt fails, i.e. it discovers it no longer
 *     holds the lease.
 *   - `relay_lease_recoveries_total` — incremented by the count of
 *     deliveries the reaper actually recovers (`IN_FLIGHT` → `PENDING`).
 *
 * `relay_worker_*` names extend the established `relay_` convention for
 * things docs/08 doesn't name explicitly (the PostgreSQL-level
 * claimed/stale/error distinction, active lease count, loop duration) —
 * same non-silent-extension pattern as `relay_reconciliation_*` from the
 * prior PR.
 *
 * This PR adds the outbound HTTP delivery layer and wires up the
 * remaining docs/08-OBSERVABILITY.md "Delivery" names —
 * `relay_deliveries_total`, `relay_delivery_duration_seconds`,
 * `relay_delivery_attempts_total`, `relay_delivery_retries_total`,
 * `relay_delivery_failures_total` — plus two documented non-silent
 * extensions for things docs/08 doesn't name (`relay_delivery_timeouts_total`,
 * `relay_delivery_lease_lost_total`), same convention as `relay_worker_*`.
 * See `execution/delivery-executor.ts` for exactly what increments each.
 *
 * This PR adds destination isolation (ADR-005, ADR-009): distributed
 * concurrency, rate limiting, and circuit-breaker coordination, all
 * `relay_destination_*` names, matching docs/08-OBSERVABILITY.md's
 * example set exactly (`_concurrency_acquire_total`,
 * `_concurrency_rejected_total`, `_rate_limit_rejected_total`,
 * `_circuit_open_total`, `_circuit_half_open_total`,
 * `_circuit_transitions_total`, `_admission_latency_seconds`), plus one
 * documented non-silent extension (`_concurrency_active`, a
 * per-process gauge, same convention as `workerActiveLeases`). None are
 * labeled by destination ID — see
 * `apps/worker/src/execution/destination-admission.ts`.
 *
 * Bounded labels only (docs/08-OBSERVABILITY.md "Metric cardinality") —
 * never delivery ID, event ID, worker ID, destination ID, or destination
 * URL. Delivery outcome (`success` / `retryable_failure` /
 * `terminal_failure`) and circuit transition are fixed small-enum labels,
 * the same bounded pattern already used by
 * `workerClaimsTotal`/`workerLeaseRenewalsTotal`.
 */

import { Counter, Gauge, Histogram, Registry } from 'prom-client';

export interface SchedulerMetrics {
  registry: Registry;
  readyDeliveries: Gauge;
  schedulerLagSeconds: Gauge;
  reconciliationRunsTotal: Counter<'result'>;
  reconciliationDurationSeconds: Histogram<'result'>;
  reconciliationBatchSize: Histogram;
  reconciliationSyncedTotal: Counter;
  reconciliationStaleRemovedTotal: Counter;
  schedulerClaimsTotal: Counter;
  leaseExpirationsTotal: Counter;
  leaseRecoveriesTotal: Counter;
  workerClaimsTotal: Counter<'result'>;
  workerLeaseRenewalsTotal: Counter<'result'>;
  workerActiveLeases: Gauge;
  workerLoopDurationSeconds: Histogram<'loop'>;
  deliveriesTotal: Counter<'outcome'>;
  deliveryDurationSeconds: Histogram<'outcome'>;
  deliveryAttemptsTotal: Counter;
  deliveryRetriesTotal: Counter;
  deliveryFailuresTotal: Counter<'reason'>;
  deliveryTimeoutsTotal: Counter<'phase'>;
  deliveryLeaseLostTotal: Counter;
  destinationConcurrencyAcquireTotal: Counter;
  destinationConcurrencyRejectedTotal: Counter;
  destinationConcurrencyActive: Gauge;
  destinationRateLimitRejectedTotal: Counter;
  destinationCircuitOpenTotal: Counter;
  destinationCircuitHalfOpenTotal: Counter;
  destinationCircuitTransitionsTotal: Counter<'transition'>;
  destinationAdmissionLatencySeconds: Histogram;
  /** ADR-012 — this worker publishing a delivery lifecycle event to the
   * WebSocket Redis channel. `apps/api` has its own equal-named producer
   * counterparts (`apps/api/src/ws/metrics.ts`); both feed the same
   * metric *names*, but each process registers its own `Registry`
   * instance/`/metrics` endpoint, so there's no double-counting. */
  websocketEventsPublishedTotal: Counter;
  websocketPublishFailuresTotal: Counter;
}

export function createSchedulerMetrics(registry: Registry = new Registry()): SchedulerMetrics {
  const readyDeliveries = new Gauge({
    name: 'relay_scheduler_ready_deliveries',
    help: 'Number of deliveries currently ready to claim in the Redis schedule.',
    registers: [registry],
  });

  const schedulerLagSeconds = new Gauge({
    name: 'relay_scheduler_lag_seconds',
    help: 'Age in seconds of the oldest unclaimed ready delivery in the Redis schedule.',
    registers: [registry],
  });

  const reconciliationRunsTotal = new Counter({
    name: 'relay_reconciliation_runs_total',
    help: 'Total reconciliation runs, by result.',
    labelNames: ['result'] as const,
    registers: [registry],
  });

  const reconciliationDurationSeconds = new Histogram({
    name: 'relay_reconciliation_duration_seconds',
    help: 'Reconciliation run duration in seconds, by result.',
    labelNames: ['result'] as const,
    registers: [registry],
  });

  const reconciliationBatchSize = new Histogram({
    name: 'relay_reconciliation_batch_size',
    help: 'Number of deliveries synced to Redis per reconciliation run.',
    buckets: [0, 1, 10, 50, 100, 500, 1000, 5000],
    registers: [registry],
  });

  const reconciliationSyncedTotal = new Counter({
    name: 'relay_reconciliation_synced_deliveries_total',
    help: 'Total deliveries synced from PostgreSQL to the Redis schedule by reconciliation.',
    registers: [registry],
  });

  const reconciliationStaleRemovedTotal = new Counter({
    name: 'relay_reconciliation_stale_entries_removed_total',
    help: 'Total Redis schedule entries removed because PostgreSQL no longer considers them pending.',
    registers: [registry],
  });

  const schedulerClaimsTotal = new Counter({
    name: 'relay_scheduler_claims_total',
    help: 'Total candidate delivery IDs received from the Redis scheduler (coordination claim, not authoritative).',
    registers: [registry],
  });

  const leaseExpirationsTotal = new Counter({
    name: 'relay_lease_expirations_total',
    help: "Total times an owning worker discovered it no longer held a delivery's lease (a renewal attempt failed).",
    registers: [registry],
  });

  const leaseRecoveriesTotal = new Counter({
    name: 'relay_lease_recoveries_total',
    help: 'Total deliveries recovered from an expired lease (in_flight -> pending) by the reaper.',
    registers: [registry],
  });

  const workerClaimsTotal = new Counter({
    name: 'relay_worker_pg_claims_total',
    help: 'Total PostgreSQL authoritative claim attempts, by result.',
    labelNames: ['result'] as const, // 'claimed' | 'stale' | 'error'
    registers: [registry],
  });

  const workerLeaseRenewalsTotal = new Counter({
    name: 'relay_worker_lease_renewals_total',
    help: 'Total lease renewal attempts, by result.',
    labelNames: ['result'] as const, // 'success' | 'failure' | 'error'
    registers: [registry],
  });

  const workerActiveLeases = new Gauge({
    name: 'relay_worker_active_leases',
    help: 'Number of deliveries this worker process currently believes it holds a lease on.',
    registers: [registry],
  });

  const workerLoopDurationSeconds = new Histogram({
    name: 'relay_worker_loop_duration_seconds',
    help: 'Duration in seconds of one claim-loop or reaper-loop tick, by loop.',
    labelNames: ['loop'] as const, // 'claim' | 'reaper'
    registers: [registry],
  });

  const deliveriesTotal = new Counter({
    name: 'relay_deliveries_total',
    help: 'Total deliveries that reached a terminal outcome, by outcome.',
    labelNames: ['outcome'] as const, // 'succeeded' | 'failed' | 'dead'
    registers: [registry],
  });

  const deliveryDurationSeconds = new Histogram({
    name: 'relay_delivery_duration_seconds',
    help: 'Duration in seconds of one outbound HTTP delivery attempt, by classified outcome.',
    labelNames: ['outcome'] as const, // 'success' | 'retryable_failure' | 'terminal_failure'
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25],
    registers: [registry],
  });

  const deliveryAttemptsTotal = new Counter({
    name: 'relay_delivery_attempts_total',
    help: 'Total outbound HTTP delivery attempts actually executed.',
    registers: [registry],
  });

  const deliveryRetriesTotal = new Counter({
    name: 'relay_delivery_retries_total',
    help: 'Total attempts classified as a retryable failure and rescheduled.',
    registers: [registry],
  });

  const deliveryFailuresTotal = new Counter({
    name: 'relay_delivery_failures_total',
    help: 'Total attempts classified as a failure, by reason.',
    labelNames: ['reason'] as const, // 'terminal' | 'exhausted'
    registers: [registry],
  });

  const deliveryTimeoutsTotal = new Counter({
    name: 'relay_delivery_timeouts_total',
    help: 'Total outbound HTTP attempts that timed out, by phase.',
    labelNames: ['phase'] as const, // 'response' | 'total'
    registers: [registry],
  });

  const deliveryLeaseLostTotal = new Counter({
    name: 'relay_delivery_lease_lost_total',
    help: 'Total completed HTTP attempts whose delivery outcome could not be committed because the lease was no longer owned.',
    registers: [registry],
  });

  const destinationConcurrencyAcquireTotal = new Counter({
    name: 'relay_destination_concurrency_acquire_total',
    help: 'Total destination concurrency slots successfully acquired.',
    registers: [registry],
  });

  const destinationConcurrencyRejectedTotal = new Counter({
    name: 'relay_destination_concurrency_rejected_total',
    help: 'Total admission attempts rejected because a destination was at its concurrency limit.',
    registers: [registry],
  });

  const destinationConcurrencyActive = new Gauge({
    name: 'relay_destination_concurrency_active',
    help: 'Number of destination concurrency slots this worker process currently holds, summed across all destinations.',
    registers: [registry],
  });

  const destinationRateLimitRejectedTotal = new Counter({
    name: 'relay_destination_rate_limit_rejected_total',
    help: 'Total admission attempts rejected by a destination rate limit.',
    registers: [registry],
  });

  const destinationCircuitOpenTotal = new Counter({
    name: 'relay_destination_circuit_open_total',
    help: 'Total admission attempts rejected because a destination circuit was open.',
    registers: [registry],
  });

  const destinationCircuitHalfOpenTotal = new Counter({
    name: 'relay_destination_circuit_half_open_total',
    help: 'Total half-open probes granted for a destination circuit.',
    registers: [registry],
  });

  const destinationCircuitTransitionsTotal = new Counter({
    name: 'relay_destination_circuit_transitions_total',
    help: 'Total destination circuit-breaker state transitions, by transition.',
    labelNames: ['transition'] as const, // closed_to_open | open_to_half_open | half_open_to_closed | half_open_to_open
    registers: [registry],
  });

  const destinationAdmissionLatencySeconds = new Histogram({
    name: 'relay_destination_admission_latency_seconds',
    help: 'Duration in seconds of the circuit + rate-limit + concurrency admission check phase, before HTTP execution or rejection.',
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
    registers: [registry],
  });

  const websocketEventsPublishedTotal = new Counter({
    name: 'relay_websocket_events_published_total',
    help: 'Total delivery lifecycle events successfully published to the Redis pub/sub channel.',
    registers: [registry],
  });

  const websocketPublishFailuresTotal = new Counter({
    name: 'relay_websocket_publish_failures_total',
    help: 'Total delivery lifecycle event publications that failed (Redis unavailable/errored).',
    registers: [registry],
  });

  return {
    registry,
    readyDeliveries,
    schedulerLagSeconds,
    reconciliationRunsTotal,
    reconciliationDurationSeconds,
    reconciliationBatchSize,
    reconciliationSyncedTotal,
    reconciliationStaleRemovedTotal,
    schedulerClaimsTotal,
    leaseExpirationsTotal,
    leaseRecoveriesTotal,
    workerClaimsTotal,
    workerLeaseRenewalsTotal,
    workerActiveLeases,
    workerLoopDurationSeconds,
    deliveriesTotal,
    deliveryDurationSeconds,
    deliveryAttemptsTotal,
    deliveryRetriesTotal,
    deliveryFailuresTotal,
    deliveryTimeoutsTotal,
    deliveryLeaseLostTotal,
    destinationConcurrencyAcquireTotal,
    destinationConcurrencyRejectedTotal,
    destinationConcurrencyActive,
    destinationRateLimitRejectedTotal,
    destinationCircuitOpenTotal,
    destinationCircuitHalfOpenTotal,
    destinationCircuitTransitionsTotal,
    destinationAdmissionLatencySeconds,
    websocketEventsPublishedTotal,
    websocketPublishFailuresTotal,
  };
}
