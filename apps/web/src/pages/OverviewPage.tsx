import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';

import { listDeliveries } from '../api/deliveries';
import { listDlq } from '../api/dlq';
import { StatusBadge } from '../components/StatusBadge';
import { EmptyState, ErrorState, LoadingState, errorMessage } from '../components/States';
import { formatDateTime } from '../lib/format';

const RECENT_LIMIT = 20;
const RECENT_DEAD_LIMIT = 10;

/**
 * Every number on this page is derived only from the bounded, recent
 * samples fetched below (task section 5: "do not fabricate metrics"; no
 * aggregate/analytics endpoint exists in the API, so nothing here claims
 * to be a full-dataset statistic — each section is labeled "recent").
 */
export function OverviewPage() {
  const recentQuery = useQuery({
    queryKey: ['overview', 'recent'],
    queryFn: () => listDeliveries({ limit: RECENT_LIMIT }),
  });
  const deadQuery = useQuery({
    queryKey: ['overview', 'dead'],
    queryFn: () => listDlq({ limit: RECENT_DEAD_LIMIT }),
  });

  if (recentQuery.isPending || deadQuery.isPending)
    return <LoadingState label="Loading overview…" />;
  if (recentQuery.isError) {
    return (
      <ErrorState
        message={errorMessage(recentQuery.error)}
        onRetry={() => void recentQuery.refetch()}
      />
    );
  }
  if (deadQuery.isError) {
    return (
      <ErrorState
        message={errorMessage(deadQuery.error)}
        onRetry={() => void deadQuery.refetch()}
      />
    );
  }

  const recent = recentQuery.data.deliveries;
  const dead = deadQuery.data.entries;
  const replays = recent.filter((d) => d.replayedFrom);

  const statusCounts = recent.reduce<Record<string, number>>((acc, d) => {
    acc[d.status] = (acc[d.status] ?? 0) + 1;
    return acc;
  }, {});

  const destinationActivity = new Map<string, { name: string; count: number }>();
  for (const d of recent) {
    const existing = destinationActivity.get(d.destinationId);
    destinationActivity.set(d.destinationId, {
      name: d.destinationName,
      count: (existing?.count ?? 0) + 1,
    });
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-xl font-semibold text-slate-900">Overview</h1>

      <section>
        <h2 className="mb-2 text-sm font-semibold text-slate-700">
          Status breakdown (last {recent.length} deliveries)
        </h2>
        {Object.keys(statusCounts).length === 0 ? (
          <EmptyState title="No deliveries yet" />
        ) : (
          <div className="flex flex-wrap gap-2">
            {Object.entries(statusCounts).map(([status, count]) => (
              <div
                key={status}
                className="flex items-center gap-2 rounded-md border border-slate-200 bg-white px-3 py-2"
              >
                <StatusBadge status={status} />
                <span className="text-sm font-medium text-slate-700">{count}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold text-slate-700">Recent delivery activity</h2>
        {recent.length === 0 ? (
          <EmptyState title="No deliveries yet" />
        ) : (
          <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
            {recent.slice(0, 10).map((d) => (
              <li
                key={d.deliveryId}
                className="flex items-center justify-between px-3 py-2 text-sm"
              >
                <Link
                  to={`/deliveries/${d.deliveryId}`}
                  className="font-mono text-slate-700 underline"
                >
                  {d.deliveryId}
                </Link>
                <span className="text-slate-500">{d.destinationName}</span>
                <StatusBadge status={d.status} />
                <span className="text-slate-400">{formatDateTime(d.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold text-slate-700">
          Recent failures / dead deliveries
        </h2>
        {dead.length === 0 ? (
          <EmptyState
            title="No dead deliveries"
            hint="Nothing in the dead letter queue recently."
          />
        ) : (
          <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
            {dead.map((d) => (
              <li
                key={d.deliveryId}
                className="flex items-center justify-between px-3 py-2 text-sm"
              >
                <Link
                  to={`/deliveries/${d.deliveryId}`}
                  className="font-mono text-slate-700 underline"
                >
                  {d.deliveryId}
                </Link>
                <span className="text-slate-500">{d.destinationName}</span>
                <span className="text-slate-400">{formatDateTime(d.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
        <Link to="/dlq" className="mt-2 inline-block text-xs font-medium text-slate-500 underline">
          View full dead letter queue →
        </Link>
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold text-slate-700">
          Recent replay activity (from the sample above)
        </h2>
        {replays.length === 0 ? (
          <EmptyState title="No replays among recent deliveries" />
        ) : (
          <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
            {replays.map((d) => (
              <li
                key={d.deliveryId}
                className="flex items-center justify-between px-3 py-2 text-sm"
              >
                <Link
                  to={`/deliveries/${d.deliveryId}`}
                  className="font-mono text-slate-700 underline"
                >
                  {d.deliveryId}
                </Link>
                <span className="text-slate-400">
                  replayed from{' '}
                  <Link to={`/deliveries/${d.replayedFrom}`} className="underline">
                    {d.replayedFrom}
                  </Link>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold text-slate-700">
          Destination activity (from the sample above)
        </h2>
        {destinationActivity.size === 0 ? (
          <EmptyState title="No destination activity" />
        ) : (
          <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
            {Array.from(destinationActivity.entries()).map(([id, info]) => (
              <li key={id} className="flex items-center justify-between px-3 py-2 text-sm">
                <span className="text-slate-700">{info.name}</span>
                <span className="text-slate-400">{info.count} recent deliveries</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
