/**
 * The contract `claim-loop.ts` hands a successfully-claimed delivery off
 * to. `execution/delivery-executor.ts` implements this for real (outbound
 * HTTP delivery); `noopExecutionPlaceholder` below remains as the default
 * used by tests that don't care about execution behavior.
 *
 * The full claimed `DeliveryRow` is passed (not just its id) so an
 * implementation has `attemptCount`, `eventId`, `destinationId`, etc.
 * without an extra round-trip for fields the claim already returned.
 * `renew` lets an implementation explicitly extend its own lease around
 * slow work without depending on `LeaseRenewalLoop`'s fixed interval —
 * not used by the default no-op, and not required for correctness (the
 * final commit's conditional UPDATE is what actually matters — see
 * `delivery-executor.ts`'s doc comment).
 */
import type { DeliveryRow } from '@relay/db';

export type ExecuteClaimedDelivery = (
  delivery: DeliveryRow,
  ctx: { renew: () => Promise<boolean> },
) => Promise<void>;

/**
 * Default placeholder: resolves immediately, performing no work. This is
 * deliberately NOT fake HTTP behavior — it's an explicit no-op standing
 * in for "no execution layer configured." Once it resolves, the claim
 * loop stops renewing the lease; if nothing else renews or completes it,
 * the reaper recovers it later, making it schedulable again for whatever
 * eventually does execute it. No delivery state (succeeded/failed/retry)
 * is invented here — that requires the real execution layer's classified
 * result.
 */
export const noopExecutionPlaceholder: ExecuteClaimedDelivery = () => Promise.resolve();
