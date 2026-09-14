/**
 * Prometheus metrics for the scheduling/reconciliation layer.
 *
 * The scheduler/lease gauge names (`relay_scheduler_ready_deliveries`,
 * `relay_scheduler_lag_seconds`) match docs/08-OBSERVABILITY.md "Metrics"
 * > "Scheduler/leases" exactly. `relay_scheduler_claims_total` and the
 * lease-expiration/recovery counters from that same doc section are
 * intentionally NOT registered here: this PR provides the atomic claim
 * primitive (`claimReadyDeliveries` in `@relay/redis`) but nothing yet
 * calls it in a running loop — that happens once the delivery worker
 * (next PR) exists. Registering an always-zero counter would be
 * misleading instrumentation.
 *
 * `relay_reconciliation_*` names are NOT in docs/08-OBSERVABILITY.md's
 * fixed metric list (that doc has no "Reconciliation" subsection) — they
 * extend the established `relay_` naming convention to cover what this
 * PR actually added, per the task's own request for reconciliation
 * metrics. Flagged here and in CHANGELOG.md as a documented,
 * non-silent addition.
 *
 * Bounded labels only (docs/08-OBSERVABILITY.md "Metric cardinality") —
 * never delivery ID/event ID.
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

  return {
    registry,
    readyDeliveries,
    schedulerLagSeconds,
    reconciliationRunsTotal,
    reconciliationDurationSeconds,
    reconciliationBatchSize,
    reconciliationSyncedTotal,
    reconciliationStaleRemovedTotal,
  };
}
