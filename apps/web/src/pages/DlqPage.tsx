import { useQuery } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { Link } from 'react-router-dom';

import { listDlq } from '../api/dlq';
import { LoadMore } from '../components/Pagination';
import { StatusBadge } from '../components/StatusBadge';
import { EmptyState, ErrorState, LoadingState, errorMessage } from '../components/States';
import { formatDateTime } from '../lib/format';

const PAGE_SIZE = 25;

interface Filters {
  destinationId: string;
  sourceId: string;
  createdAfter: string;
  createdBefore: string;
}

const EMPTY_FILTERS: Filters = {
  destinationId: '',
  sourceId: '',
  createdAfter: '',
  createdBefore: '',
};

export function DlqPage() {
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [draft, setDraft] = useState<Filters>(EMPTY_FILTERS);
  const [cursorStack, setCursorStack] = useState<Array<string | null>>([null]);
  const cursor = cursorStack[cursorStack.length - 1] ?? null;

  const query = useQuery({
    queryKey: ['dlq', { filters, cursor }],
    queryFn: () =>
      listDlq({
        limit: PAGE_SIZE,
        cursor,
        destinationId: filters.destinationId || undefined,
        sourceId: filters.sourceId || undefined,
        createdAfter: filters.createdAfter
          ? new Date(filters.createdAfter).toISOString()
          : undefined,
        createdBefore: filters.createdBefore
          ? new Date(filters.createdBefore).toISOString()
          : undefined,
      }),
  });

  function applyFilters(event: FormEvent) {
    event.preventDefault();
    setFilters(draft);
    setCursorStack([null]);
  }

  function handleLoadMore() {
    if (query.data?.nextCursor) setCursorStack((stack) => [...stack, query.data.nextCursor]);
  }

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-xl font-semibold text-slate-900">Dead Letter Queue</h1>

      <form onSubmit={applyFilters} className="flex flex-wrap items-end gap-3 text-sm">
        <label className="flex flex-col gap-1">
          <span className="text-slate-600">Destination ID</span>
          <input
            value={draft.destinationId}
            onChange={(e) => setDraft((f) => ({ ...f, destinationId: e.target.value }))}
            className="rounded-md border border-slate-300 px-2 py-1"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-slate-600">Source ID</span>
          <input
            value={draft.sourceId}
            onChange={(e) => setDraft((f) => ({ ...f, sourceId: e.target.value }))}
            className="rounded-md border border-slate-300 px-2 py-1"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-slate-600">Created after</span>
          <input
            type="datetime-local"
            value={draft.createdAfter}
            onChange={(e) => setDraft((f) => ({ ...f, createdAfter: e.target.value }))}
            className="rounded-md border border-slate-300 px-2 py-1"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-slate-600">Created before</span>
          <input
            type="datetime-local"
            value={draft.createdBefore}
            onChange={(e) => setDraft((f) => ({ ...f, createdBefore: e.target.value }))}
            className="rounded-md border border-slate-300 px-2 py-1"
          />
        </label>
        <button
          type="submit"
          className="rounded-md bg-slate-900 px-3 py-1.5 font-medium text-white hover:bg-slate-700"
        >
          Apply filters
        </button>
      </form>

      {query.isPending ? <LoadingState label="Loading dead letter queue…" /> : null}
      {query.isError ? (
        <ErrorState message={errorMessage(query.error)} onRetry={() => void query.refetch()} />
      ) : null}
      {query.isSuccess && query.data.entries.length === 0 ? (
        <EmptyState title="No dead deliveries" hint="Nothing matches these filters." />
      ) : null}

      {query.isSuccess && query.data.entries.length > 0 ? (
        <div className="overflow-x-auto rounded-md border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-xs font-medium uppercase text-slate-500">
              <tr>
                <th className="px-3 py-2">Delivery</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Destination</th>
                <th className="px-3 py-2">Source</th>
                <th className="px-3 py-2">Last attempt</th>
                <th className="px-3 py-2">Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {query.data.entries.map((d) => (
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
                  <td className="px-3 py-2 text-slate-500">
                    {d.lastAttempt
                      ? `#${d.lastAttempt.attemptNumber} · ${d.lastAttempt.statusCode ?? 'no response'}`
                      : '—'}
                  </td>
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
