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
 * Bounded labels only (docs/08-OBSERVABILITY.md "Metric cardinality") —
 * never delivery ID, event ID, or worker ID.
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
  };
}
