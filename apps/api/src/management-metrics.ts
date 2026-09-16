/**
 * Prometheus metrics for delivery inspection, DLQ, and replay
 * (docs/08-OBSERVABILITY.md doesn't yet name these; documented non-silent
 * extensions, same convention as `relay_worker_*`/`relay_destination_*`
 * from prior PRs). Bounded labels only — never delivery/event/request ID
 * or a destination URL.
 *
 * `relay_dlq_entries_total` counts entries actually returned across all
 * `GET /api/v1/dlq` calls (a running total of DLQ rows served through the
 * API), not a live gauge of current DLQ size — computing the latter would
 * require an additional unbounded `COUNT(*)` query this PR doesn't
 * otherwise need.
 */

import { Counter, Registry } from 'prom-client';

export interface ManagementMetrics {
  registry: Registry;
  dlqEntriesTotal: Counter;
  deliveryReplaysTotal: Counter<'outcome'>;
  deliveryReplayFailuresTotal: Counter<'reason'>;
}

/** `outcome` is bounded: a replay call that actually resulted in a
 * delivery being (or already having been) replayed. */
export type ReplayOutcomeLabel = 'created' | 'idempotent';

/** `reason` is bounded to a fixed set — a rejection (not found /
 * ineligible) is not counted here; only genuine failures are. */
export type ReplayFailureReason = 'redis_schedule_failed' | 'internal_error';

export function createManagementMetrics(registry: Registry = new Registry()): ManagementMetrics {
  const dlqEntriesTotal = new Counter({
    name: 'relay_dlq_entries_total',
    help: 'Total DLQ (dead-letter) entries served across all GET /api/v1/dlq responses.',
    registers: [registry],
  });

  const deliveryReplaysTotal = new Counter({
    name: 'relay_delivery_replays_total',
    help: 'Total successful replay calls, by outcome.',
    labelNames: ['outcome'] as const,
    registers: [registry],
  });

  const deliveryReplayFailuresTotal = new Counter({
    name: 'relay_delivery_replay_failures_total',
    help: 'Total replay calls that failed unexpectedly (not a business rejection), by reason.',
    labelNames: ['reason'] as const,
    registers: [registry],
  });

  return { registry, dlqEntriesTotal, deliveryReplaysTotal, deliveryReplayFailuresTotal };
}
