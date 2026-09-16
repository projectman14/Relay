/**
 * Cursor-based "load more" control — never client-side pagination of a
 * fully-loaded set. The caller owns the cursor stack; this component only
 * renders the affordances (task instruction: server-side pagination
 * boundaries only).
 */
export function LoadMore({
  onLoadMore,
  hasMore,
  loading,
}: {
  onLoadMore: () => void;
  hasMore: boolean;
  loading: boolean;
}) {
  if (!hasMore) return null;
  return (
    <div className="flex justify-center py-4">
      <button
        type="button"
        onClick={onLoadMore}
        disabled={loading}
        className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
      >
        {loading ? 'Loading…' : 'Load more'}
      </button>
    </div>
  );
}
