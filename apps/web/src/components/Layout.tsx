import { useQueryClient } from '@tanstack/react-query';
import { NavLink, Outlet } from 'react-router-dom';

import { useAuth } from '../auth/AuthContext';
import { useEventStream } from '../ws/useEventStream';
import { ConnectionIndicator } from './ConnectionIndicator';

const NAV_ITEMS = [
  { to: '/', label: 'Overview', end: true },
  { to: '/deliveries', label: 'Deliveries', end: false },
  { to: '/dlq', label: 'Dead Letter Queue', end: false },
  { to: '/api-keys', label: 'API Keys', end: false },
];

/** Single mount point for the app's one WebSocket connection
 * (see `ws/useEventStream.ts`). */
export function Layout() {
  const queryClient = useQueryClient();
  const status = useEventStream(queryClient);
  const { logout } = useAuth();

  return (
    <div className="flex min-h-screen bg-slate-50">
      <nav
        aria-label="Primary"
        className="flex w-56 flex-col border-r border-slate-200 bg-white px-3 py-4"
      >
        <div className="mb-6 px-2 text-lg font-semibold text-slate-900">Relay</div>
        <ul className="flex flex-1 flex-col gap-1">
          {NAV_ITEMS.map((item) => (
            <li key={item.to}>
              <NavLink
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  `block rounded-md px-2 py-1.5 text-sm font-medium ${
                    isActive ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'
                  }`
                }
              >
                {item.label}
              </NavLink>
            </li>
          ))}
        </ul>
        <div className="flex flex-col gap-3 border-t border-slate-200 pt-3">
          <ConnectionIndicator status={status} />
          <button
            type="button"
            onClick={logout}
            className="text-left text-xs font-medium text-slate-500 hover:text-slate-800"
          >
            Sign out
          </button>
        </div>
      </nav>
      <main className="flex-1 overflow-x-auto p-6">
        <Outlet />
      </main>
    </div>
  );
}
