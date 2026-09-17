import type { ConnectionStatus } from '../ws/eventStream';

const LABELS: Record<ConnectionStatus, string> = {
  live: 'Live',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
};

const DOT_STYLES: Record<ConnectionStatus, string> = {
  live: 'bg-green-500',
  reconnecting: 'bg-amber-500 animate-pulse',
  offline: 'bg-slate-400',
};

export function ConnectionIndicator({ status }: { status: ConnectionStatus }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600"
      role="status"
      aria-label={`Live updates: ${LABELS[status]}`}
    >
      <span className={`h-2 w-2 rounded-full ${DOT_STYLES[status]}`} aria-hidden="true" />
      {LABELS[status]}
    </span>
  );
}
