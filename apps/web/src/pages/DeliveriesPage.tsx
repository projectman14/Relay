import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';

import { listDeliveries } from '../api/deliveries';
import type { DeliveryStatus } from '../api/types';
import { LoadMore } from '../components/Pagination';
import { StatusBadge } from '../components/StatusBadge';
import { EmptyState, ErrorState, LoadingState, errorMessage } from '../components/States';
import { formatDateTime } from '../lib/format';

const STATUS_OPTIONS: Array<DeliveryStatus | ''> = [
  '',
  'pending',
  'in_flight',
  'succeeded',
  'failed',
  'dead',
  'paused',
];

const PAGE_SIZE = 25;

export function DeliveriesPage() {
  const [status, setStatus] = useState<DeliveryStatus | ''>('');
  // Stack of cursors visited so far — server-side pagination only; the
  // full dataset is never loaded into the browser (task section 6).
  const [cursorStack, setCursorStack] = useState<Array<string | null>>([null]);
  const cursor = cursorStack[cursorStack.length - 1] ?? null;

  const query = useQuery({
    queryKey: ['deliveries', { status, cursor }],
    queryFn: () => listDeliveries({ limit: PAGE_SIZE, cursor, status: status || undefined }),
  });

  function handleStatusChange(next: DeliveryStatus | '') {
    setStatus(next);
    setCursorStack([null]);
  }

  function handleLoadMore() {
    if (query.data?.nextCursor) setCursorStack((stack) => [...stack, query.data.nextCursor]);
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold text-slate-900">Deliveries</h1>
        <label className="flex items-center gap-2 text-sm">
          <span className="text-slate-600">Status</span>
          <select
            value={status}
            onChange={(event) => handleStatusChange(event.target.value as DeliveryStatus | '')}
            className="rounded-md border border-slate-300 px-2 py-1 text-sm"
          >
            {STATUS_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {option === '' ? 'All' : option.replace('_', ' ')}
              </option>
            ))}
          </select>
        </label>
      </div>

      {query.isPending ? <LoadingState label="Loading deliveries…" /> : null}
      {query.isError ? (
        <ErrorState message={errorMessage(query.error)} onRetry={() => void query.refetch()} />
      ) : null}

      {query.isSuccess && query.data.deliveries.length === 0 ? (
        <EmptyState title="No deliveries found" hint="Try a different status filter." />
      ) : null}

      {query.isSuccess && query.data.deliveries.length > 0 ? (
        <div className="overflow-x-auto rounded-md border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-xs font-medium uppercase text-slate-500">
              <tr>
                <th className="px-3 py-2">Delivery</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Destination</th>
                <th className="px-3 py-2">Source</th>
                <th className="px-3 py-2">Attempts</th>
                <th className="px-3 py-2">Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {query.data.deliveries.map((d) => (
                <tr key={d.deliveryId}>
                  <td className="px-3 py-2">
                    <Link
                      to={`/deliveries/${d.deliveryId}`}
                      className="font-mono text-xs underline"
                    >
                      {d.deliveryId}
                    </Link>
                  </td>
                  <td className="px-3 py-2">
                    <StatusBadge status={d.status} />
                  </td>
                  <td className="px-3 py-2 text-slate-700">{d.destinationName}</td>
                  <td className="px-3 py-2 font-mono text-xs text-slate-500">{d.sourceId}</td>
                  <td className="px-3 py-2 text-slate-700">{d.attemptCount}</td>
                  <td className="px-3 py-2 text-slate-500">{formatDateTime(d.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {query.isSuccess ? (
        <LoadMore
          onLoadMore={handleLoadMore}
          hasMore={query.data.nextCursor !== null}
          loading={query.isFetching}
        />
      ) : null}
    </div>
  );
}
