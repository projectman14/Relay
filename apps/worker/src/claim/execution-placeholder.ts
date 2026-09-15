/**
 * The execution layer this PR intentionally does not implement.
 * `claim-loop.ts` hands a successfully-claimed delivery off to a function
 * matching this shape once outbound HTTP delivery exists (a later PR).
 *
 * `deliveryId` is provided so a real implementation can look up what it
 * needs; `renew` lets it explicitly extend its own lease around slow
 * work without depending on `LeaseRenewalLoop`'s fixed interval — not
 * used by the default no-op.
 */
export type ExecuteClaimedDelivery = (
  deliveryId: string,
  ctx: { renew: () => Promise<boolean> },
) => Promise<void>;

/**
 * Default placeholder: resolves immediately, performing no work. This is
 * deliberately NOT fake HTTP behavior — it's an explicit no-op standing
 * in for "the execution layer doesn't exist yet." Once it resolves, the
 * claim loop stops renewing the lease; if nothing else renews or
 * completes it, the reaper recovers it later, making it schedulable
 * again for whatever eventually does execute it. No delivery state
 * (succeeded/failed/retry) is invented here — that requires the real
 * execution layer's classified result.
 */
export const noopExecutionPlaceholder: ExecuteClaimedDelivery = () => Promise.resolve();
