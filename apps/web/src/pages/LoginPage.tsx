import { type FormEvent, useState } from 'react';
import { Navigate } from 'react-router-dom';

import { useAuth } from '../auth/AuthContext';

export function LoginPage() {
  const { isAuthenticated, login } = useAuth();
  const [value, setValue] = useState('');

  if (isAuthenticated) return <Navigate to="/" replace />;

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = value.trim();
    if (!trimmed) return;
    login(trimmed);
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4">
      <div className="w-full max-w-sm rounded-lg border border-slate-200 bg-white p-6 shadow-sm">
        <h1 className="text-lg font-semibold text-slate-900">Relay</h1>
        <p className="mt-1 text-sm text-slate-500">
          Sign in with a Relay management API key to view delivery activity.
        </p>
        <form onSubmit={handleSubmit} className="mt-4 flex flex-col gap-3">
          <label htmlFor="api-key" className="text-sm font-medium text-slate-700">
            API key
          </label>
          <input
            id="api-key"
            name="api-key"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder="rk_live_…"
            className="rounded-md border border-slate-300 px-3 py-2 text-sm focus:border-slate-500 focus:outline-none focus:ring-1 focus:ring-slate-500"
          />
          <button
            type="submit"
            disabled={!value.trim()}
            className="rounded-md bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50"
          >
            Sign in
          </button>
          <p className="text-xs text-slate-400">
            Your key is stored only in this browser tab&apos;s session storage and is never sent
            anywhere except Relay&apos;s own API.
          </p>
        </form>
      </div>
    </div>
  );
}
