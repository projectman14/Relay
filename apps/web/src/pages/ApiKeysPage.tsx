import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';

import { createApiKey, listApiKeys, revokeApiKey, rotateApiKey } from '../api/apiKeys';
import type { ApiKeyCreated } from '../api/types';
import { CopyButton } from '../components/CopyButton';
import { EmptyState, ErrorState, LoadingState, errorMessage } from '../components/States';
import { formatDateTime } from '../lib/format';

/** Shown exactly once, right after create/rotate — this component's local
 * state is the only place the plaintext key ever lives in the UI; once the
 * operator dismisses it, the app never tries to fetch it again (task
 * section 15). */
function OneTimeKeyReveal({
  created,
  onDismiss,
}: {
  created: ApiKeyCreated;
  onDismiss: () => void;
}) {
  return (
    <div className="rounded-md border-2 border-amber-400 bg-amber-50 p-4">
      <p className="text-sm font-semibold text-amber-900">
        Copy this key now — it will not be shown again.
      </p>
      <div className="mt-2 flex items-center gap-2">
        <code className="flex-1 overflow-x-auto rounded bg-white px-2 py-1.5 text-sm">
          {created.key}
        </code>
        <CopyButton value={created.key} label="Copy key" />
      </div>
      <button
        type="button"
        onClick={onDismiss}
        className="mt-3 rounded-md border border-amber-400 bg-white px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100"
      >
        I&apos;ve saved this key
      </button>
    </div>
  );
}

function CreateKeyForm({ onCreated }: { onCreated: (created: ApiKeyCreated) => void }) {
  const [name, setName] = useState('');
  const mutation = useMutation({
    mutationFn: () => createApiKey({ name: name.trim() }),
    onSuccess: (created) => {
      onCreated(created);
      setName('');
    },
  });

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    mutation.mutate();
  }

  return (
    <form onSubmit={handleSubmit} className="flex items-end gap-2">
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-slate-600">New key name</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. staging-dashboard"
          className="rounded-md border border-slate-300 px-2 py-1"
        />
      </label>
      <button
        type="submit"
        disabled={!name.trim() || mutation.isPending}
        className="rounded-md bg-slate-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50"
      >
        {mutation.isPending ? 'Creating…' : 'Create key'}
      </button>
      {mutation.isError ? (
        <p role="alert" className="text-xs text-red-700">
          {errorMessage(mutation.error)}
        </p>
      ) : null}
    </form>
  );
}

export function ApiKeysPage() {
  const queryClient = useQueryClient();
  const [revealed, setRevealed] = useState<ApiKeyCreated | null>(null);

  const query = useQuery({
    queryKey: ['api-keys'],
    queryFn: () => listApiKeys({ limit: 50 }),
  });

  const revokeMutation = useMutation({
    mutationFn: (id: string) => revokeApiKey(id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['api-keys'] }),
  });
  const rotateMutation = useMutation({
    mutationFn: (id: string) => rotateApiKey(id),
    onSuccess: (result) => {
      setRevealed(result.newKey);
      void queryClient.invalidateQueries({ queryKey: ['api-keys'] });
    },
  });

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-xl font-semibold text-slate-900">API Keys</h1>

      <p className="max-w-2xl text-sm text-slate-500">
        Any key in this project can manage every other key — there are no per-key roles or
        permissions. Revoking or rotating a key affects the whole project.
      </p>

      {revealed ? (
        <OneTimeKeyReveal created={revealed} onDismiss={() => setRevealed(null)} />
      ) : (
        <CreateKeyForm
          onCreated={(created) => {
            setRevealed(created);
            void queryClient.invalidateQueries({ queryKey: ['api-keys'] });
          }}
        />
      )}

      {query.isPending ? <LoadingState label="Loading API keys…" /> : null}
      {query.isError ? (
        <ErrorState message={errorMessage(query.error)} onRetry={() => void query.refetch()} />
      ) : null}
      {query.isSuccess && query.data.keys.length === 0 ? (
        <EmptyState title="No API keys yet" />
      ) : null}

      {query.isSuccess && query.data.keys.length > 0 ? (
        <div className="overflow-x-auto rounded-md border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-xs font-medium uppercase text-slate-500">
              <tr>
                <th className="px-3 py-2">Name</th>
                <th className="px-3 py-2">Prefix</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Created</th>
                <th className="px-3 py-2">Expires</th>
                <th className="px-3 py-2">Last used</th>
                <th className="px-3 py-2">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {query.data.keys.map((key) => (
                <tr key={key.id}>
                  <td className="px-3 py-2 text-slate-800">{key.name}</td>
                  <td className="px-3 py-2 font-mono text-xs text-slate-500">{key.keyPrefix}…</td>
                  <td className="px-3 py-2">
                    <span
                      className={
                        key.status === 'active'
                          ? 'text-green-700'
                          : key.status === 'revoked'
                            ? 'text-red-700'
                            : 'text-slate-400'
                      }
                    >
                      {key.status}
                    </span>
                    {key.rotatedTo ? (
                      <span className="ml-1 text-xs text-slate-400">(rotated)</span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2 text-slate-500">{formatDateTime(key.createdAt)}</td>
                  <td className="px-3 py-2 text-slate-500">{formatDateTime(key.expiresAt)}</td>
                  <td className="px-3 py-2 text-slate-500">{formatDateTime(key.lastUsedAt)}</td>
                  <td className="px-3 py-2">
                    {key.status === 'active' ? (
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            if (
                              window.confirm(
                                `Rotate "${key.name}"? The old key stays active until you revoke it separately.`,
                              )
                            ) {
                              rotateMutation.mutate(key.id);
                            }
                          }}
                          className="text-xs font-medium text-slate-600 underline hover:text-slate-900"
                        >
                          Rotate
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (window.confirm(`Revoke "${key.name}"? This cannot be undone.`)) {
                              revokeMutation.mutate(key.id);
                            }
                          }}
                          className="text-xs font-medium text-red-600 underline hover:text-red-800"
                        >
                          Revoke
                        </button>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
