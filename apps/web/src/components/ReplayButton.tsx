import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { newIdempotencyKey, replayDelivery } from '../api/deliveries';
import { ApiError } from '../api/types';

const REPLAYABLE_STATUSES = new Set(['failed', 'dead']);

/**
 * Replay eligibility is decided by the backend, not the frontend
 * (task section 11) — this only hides the button as a UX nicety for
 * statuses the API is known to reject; the POST itself still handles a
 * 409 from the backend, e.g. if the status changed between page load and
 * click.
 */
export function isReplayEligible(status: string): boolean {
  return REPLAYABLE_STATUSES.has(status);
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 409:
        return 'This delivery is no longer eligible for replay (its status changed).';
      case 404:
        return 'This delivery could not be found.';
      case 401:
        return 'Your session has expired. Please sign in again.';
      case 429:
        return `Rate limited — try again${error.retryAfterSeconds ? ` in ${error.retryAfterSeconds}s` : ' shortly'}.`;
      default:
        if (error.status >= 500) return 'The server encountered an error. You can retry safely.';
        return error.message || 'Replay failed.';
    }
  }
  return 'Network error — you can retry safely; the same request will not be duplicated.';
}

export function ReplayButton({ deliveryId, status }: { deliveryId: string; status: string }) {
  const [state, setState] = useState<'idle' | 'submitting' | 'error' | 'success'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [newDeliveryId, setNewDeliveryId] = useState<string | null>(null);
  // Preserved across a retry of the SAME intentional click (network
  // ambiguity); a fresh click after success/dismissal gets a new one.
  const idempotencyKeyRef = useRef<string | null>(null);

  // `DeliveryDetailPage` stays mounted across a `/deliveries/:id`
  // navigation (only the route param changes, not the component), so
  // this component's own local state would otherwise keep showing a
  // previous delivery's replay result after navigating to a different
  // one. Resetting during render (React's documented "adjusting state
  // when a prop changes" pattern) rather than in a `useEffect` avoids a
  // one-frame flash of the stale result before it clears.
  const [trackedDeliveryId, setTrackedDeliveryId] = useState(deliveryId);
  if (deliveryId !== trackedDeliveryId) {
    setTrackedDeliveryId(deliveryId);
    setState('idle');
    setError(null);
    setNewDeliveryId(null);
    idempotencyKeyRef.current = null;
  }

  if (!isReplayEligible(status) && state !== 'success') return null;

  async function submit() {
    if (!idempotencyKeyRef.current) idempotencyKeyRef.current = newIdempotencyKey();
    setState('submitting');
    setError(null);
    try {
      const result = await replayDelivery(deliveryId, idempotencyKeyRef.current);
      setNewDeliveryId(result.replayDeliveryId);
      setState('success');
      idempotencyKeyRef.current = null;
    } catch (err) {
      setError(errorText(err));
      setState('error');
      // Definitive rejections (backend says "no") should not be retried
      // with the same key — get a fresh one for the operator's next
      // attempt. Ambiguous failures (network/5xx) keep the same key.
      if (err instanceof ApiError && [400, 401, 404, 409].includes(err.status)) {
        idempotencyKeyRef.current = null;
      }
    }
  }

  if (state === 'success' && newDeliveryId) {
    return (
      <div className="rounded-md border border-green-200 bg-green-50 p-3 text-sm">
        <p className="font-medium text-green-800">Replay created a new delivery.</p>
        <p className="mt-1 text-green-700">
          This delivery&apos;s history above is unchanged.{' '}
          <Link to={`/deliveries/${newDeliveryId}`} className="font-medium underline">
            View new delivery →
          </Link>
        </p>
      </div>
    );
  }

  return (
    <div>
      <button
        type="button"
        onClick={() => void submit()}
        disabled={state === 'submitting'}
        className="rounded-md bg-slate-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50"
      >
        {state === 'submitting' ? 'Replaying…' : 'Replay delivery'}
      </button>
      {state === 'error' && error ? (
        <p role="alert" className="mt-2 text-xs text-red-700">
          {error}
        </p>
      ) : null}
    </div>
  );
}
