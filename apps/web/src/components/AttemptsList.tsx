import type { Attempt } from '../api/types';
import { formatDateTime, formatDuration } from '../lib/format';
import { EmptyState } from './States';

function decodeBase64(value: string): string | null {
  try {
    return atob(value);
  } catch {
    return null;
  }
}

/** Ordering is whatever the API returns (`GET .../attempts`, newest attempt
 * first per docs/05-API.md) — never re-sorted client-side. */
export function AttemptsList({ attempts }: { attempts: Attempt[] }) {
  if (attempts.length === 0) {
    return <EmptyState title="No attempts yet" hint="This delivery has not been attempted." />;
  }

  return (
    <ul className="divide-y divide-slate-200 rounded-md border border-slate-200">
      {attempts.map((attempt) => (
        <li key={attempt.id} className="p-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <span className="font-medium text-slate-900">Attempt #{attempt.attemptNumber}</span>
            <span className="text-slate-500">{formatDateTime(attempt.startedAt)}</span>
            <span className="text-slate-500">{formatDuration(attempt.durationMs)}</span>
            {attempt.statusCode !== null ? (
              <span
                className={
                  attempt.statusCode >= 200 && attempt.statusCode < 300
                    ? 'font-medium text-green-700'
                    : 'font-medium text-red-700'
                }
              >
                HTTP {attempt.statusCode}
              </span>
            ) : (
              <span className="font-medium text-red-700">No response</span>
            )}
          </div>
          {attempt.error ? <p className="mt-1 text-xs text-red-700">{attempt.error}</p> : null}
          {attempt.responseHeaders ? (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs font-medium text-slate-500">
                Response headers
              </summary>
              <pre className="mt-1 whitespace-pre-wrap break-all rounded bg-slate-50 p-2 text-xs text-slate-700">
                {JSON.stringify(attempt.responseHeaders, null, 2)}
              </pre>
            </details>
          ) : null}
          {attempt.responseBody ? (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs font-medium text-slate-500">
                Response body {attempt.responseBodyTruncated ? '(truncated)' : ''}
              </summary>
              <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-slate-50 p-2 text-xs text-slate-700">
                {decodeBase64(attempt.responseBody) ?? '(unable to decode response body)'}
              </pre>
              {attempt.responseBodyTruncated ? (
                <p className="mt-1 text-xs italic text-slate-400">
                  Response body (truncated) — the API only returns a bounded prefix.
                </p>
              ) : null}
            </details>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
