/**
 * Prometheus metrics for delivery inspection, DLQ, replay, and API-key
 * lifecycle/authentication (docs/08-OBSERVABILITY.md doesn't yet name
 * these; documented non-silent extensions, same convention as
 * `relay_worker_*`/`relay_destination_*` from prior PRs). Bounded labels
 * only — never a delivery/event/request/key ID, a destination URL, an IP
 * address, or a raw/hashed key.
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
  apiKeyCreatedTotal: Counter;
  apiKeyRevokedTotal: Counter;
  apiKeyRotatedTotal: Counter;
  authenticationFailuresTotal: Counter<'reason'>;
  authenticationRateLimitedTotal: Counter;
}

/** `outcome` is bounded: a replay call that actually resulted in a
 * delivery being (or already having been) replayed. */
export type ReplayOutcomeLabel = 'created' | 'idempotent';

/** `reason` is bounded to a fixed set — a rejection (not found /
 * ineligible) is not counted here; only genuine failures are. */
export type ReplayFailureReason = 'redis_schedule_failed' | 'internal_error';

/** `reason` is bounded: why a request failed authentication (never
 * distinguishing "unknown" from "revoked" from "expired" beyond this —
 * docs/06-SECURITY.md "Data exposure" applies to metrics too, not just
 * the HTTP response). */
export type AuthenticationFailureReason = 'missing_or_invalid_credential';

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

  const apiKeyCreatedTotal = new Counter({
    name: 'relay_api_key_created_total',
    help: 'Total API keys created.',
    registers: [registry],
  });

  const apiKeyRevokedTotal = new Counter({
    name: 'relay_api_key_revoked_total',
    help: 'Total API key revocation calls that actually revoked a key (idempotent repeats are not counted again).',
    registers: [registry],
  });

  const apiKeyRotatedTotal = new Counter({
    name: 'relay_api_key_rotated_total',
    help: 'Total API keys rotated.',
    registers: [registry],
  });

  const authenticationFailuresTotal = new Counter({
    name: 'relay_authentication_failures_total',
    help: 'Total management API authentication failures, by reason.',
    labelNames: ['reason'] as const,
    registers: [registry],
  });

  const authenticationRateLimitedTotal = new Counter({
    name: 'relay_authentication_rate_limited_total',
    help: 'Total management API requests rejected by authentication rate limiting.',
    registers: [registry],
  });

  return {
    registry,
    dlqEntriesTotal,
    deliveryReplaysTotal,
    deliveryReplayFailuresTotal,
    apiKeyCreatedTotal,
    apiKeyRevokedTotal,
    apiKeyRotatedTotal,
    authenticationFailuresTotal,
    authenticationRateLimitedTotal,
  };
}
