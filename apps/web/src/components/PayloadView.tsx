import { useMemo, useState } from 'react';

import { formatBytes } from '../lib/format';
import { CopyButton } from './CopyButton';

/**
 * Renders an untrusted payload safely. The raw bytes are the source of
 * truth (task instruction: "never replace original bytes with
 * re-serialized JSON when copying/downloading") — the "Formatted" view is
 * a read-only convenience derived from them, never what gets copied.
 * Rendering is always text inside a `<pre>`; never `dangerouslySetInnerHTML`,
 * so embedded HTML/script in a payload can never execute (task section 14).
 */
export function PayloadView({
  body,
  contentType,
}: {
  body: ArrayBuffer;
  contentType: string | null;
}) {
  const [view, setView] = useState<'formatted' | 'raw'>('formatted');

  const rawText = useMemo(() => {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(body);
    } catch {
      return null;
    }
  }, [body]);

  const isJson = contentType?.includes('application/json') ?? false;

  const formatted = useMemo(() => {
    if (!isJson || rawText === null) return null;
    try {
      return JSON.stringify(JSON.parse(rawText), null, 2);
    } catch {
      return null;
    }
  }, [isJson, rawText]);

  const isPrintable =
    rawText !== null &&
    // eslint-disable-next-line no-control-regex -- deliberately detecting control bytes to decide binary vs text rendering
    !/[\x00-\x08\x0e-\x1f]/.test(rawText);

  return (
    <div className="rounded-md border border-slate-200">
      <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-3 py-2">
        <div className="flex items-center gap-3 text-xs text-slate-500">
          <span>Content-Type: {contentType ?? 'unknown'}</span>
          <span>{formatBytes(body.byteLength)}</span>
        </div>
        <div className="flex items-center gap-2">
          {formatted ? (
            <div className="flex rounded-md border border-slate-300 text-xs">
              <button
                type="button"
                onClick={() => setView('formatted')}
                aria-pressed={view === 'formatted'}
                className={`px-2 py-1 ${view === 'formatted' ? 'bg-slate-200 font-medium' : 'bg-white'}`}
              >
                Formatted
              </button>
              <button
                type="button"
                onClick={() => setView('raw')}
                aria-pressed={view === 'raw'}
                className={`border-l border-slate-300 px-2 py-1 ${view === 'raw' ? 'bg-slate-200 font-medium' : 'bg-white'}`}
              >
                Raw
              </button>
            </div>
          ) : null}
          {rawText !== null ? <CopyButton value={rawText} label="Copy raw" /> : null}
        </div>
      </div>
      <div className="max-h-96 overflow-auto p-3">
        {!isPrintable || rawText === null ? (
          <p className="text-sm text-slate-500">
            Binary content ({formatBytes(body.byteLength)}) — cannot be displayed as text.
          </p>
        ) : (
          <pre className="whitespace-pre-wrap break-all text-xs text-slate-800">
            {view === 'formatted' && formatted ? formatted : rawText}
          </pre>
        )}
      </div>
    </div>
  );
}
