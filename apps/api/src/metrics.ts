/**
 * Prometheus metrics — docs/08-OBSERVABILITY.md "Metrics" > "Ingest".
 * Names and the set of metrics match that doc exactly; only bounded
 * labels are used (docs/08-OBSERVABILITY.md "Metric cardinality": never
 * event ID, delivery ID, request ID, arbitrary URL, or arbitrary error
 * message — those belong in logs, not labels).
 */

import { Counter, Histogram, Registry } from 'prom-client';

export interface IngestMetrics {
  registry: Registry;
  requestsTotal: Counter<'result'>;
  errorsTotal: Counter<'reason'>;
  durationSeconds: Histogram<'result'>;
  payloadBytes: Histogram;
  /** Not in docs/08-OBSERVABILITY.md's original "Ingest" list — a
   * documented non-silent extension (same convention as
   * `relay_delivery_replay_failures_total`): counts post-commit Redis
   * scheduling failures for newly-created deliveries. These are never
   * ingestion failures (the HTTP response already succeeded) — this
   * exists purely so an operator can see "immediate scheduling degraded
   * to the reconciliation backstop" instead of it disappearing silently. */
  scheduleFailuresTotal: Counter;
}

/** `result` is bounded: exactly "created" | "duplicate" | "rejected". */
export type IngestResultLabel = 'created' | 'duplicate' | 'rejected';

/**
 * `reason` is bounded to this fixed set of ingestion-error categories —
 * never a raw error message or any other unbounded value.
 */
export type IngestErrorReason =
  | 'unknown_source'
  | 'expired_source'
  | 'invalid_signature'
  | 'unverifiable_provider'
  | 'payload_too_large'
  | 'malformed_request'
  | 'database_error';

export function createIngestMetrics(registry: Registry = new Registry()): IngestMetrics {
  const requestsTotal = new Counter({
    name: 'relay_ingest_requests_total',
    help: 'Total ingestion requests, by result.',
    labelNames: ['result'] as const,
    registers: [registry],
  });

  const errorsTotal = new Counter({
    name: 'relay_ingest_errors_total',
    help: 'Total ingestion errors, by reason.',
    labelNames: ['reason'] as const,
    registers: [registry],
  });

  const durationSeconds = new Histogram({
    name: 'relay_ingest_duration_seconds',
    help: 'Ingestion request duration in seconds, by result.',
    labelNames: ['result'] as const,
    registers: [registry],
  });

  const payloadBytes = new Histogram({
    name: 'relay_ingest_payload_bytes',
    help: 'Ingestion request payload size in bytes.',
    buckets: [64, 256, 1024, 4096, 16_384, 65_536, 262_144, 1_048_576],
    registers: [registry],
  });

  const scheduleFailuresTotal = new Counter({
    name: 'relay_ingest_schedule_failures_total',
    help: 'Total failures scheduling a newly-created delivery into Redis immediately after ingest commit (reconciliation recovers these).',
    registers: [registry],
  });

  return {
    registry,
    requestsTotal,
    errorsTotal,
    durationSeconds,
    payloadBytes,
    scheduleFailuresTotal,
  };
}
