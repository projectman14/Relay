/**
 * Holds the operator's Relay management API key for this browser tab
 * (docs/06-SECURITY.md; ADR-014 "Dashboard authentication storage").
 *
 * Storage choice: `sessionStorage`, not `localStorage`. The dashboard
 * reuses Relay's existing bearer-key management API — there is no
 * second authentication system, and deliberately none was added (no
 * server-issued session/cookie), so the raw key has to live somewhere
 * in the browser between page loads. `sessionStorage` bounds its
 * lifetime to the tab (cleared on tab close, never sent automatically
 * to any origin, never shared across tabs) — meaningfully safer than
 * `localStorage`, which persists indefinitely and leaks across every
 * tab/window for the origin. This is still a real trade-off: any XSS
 * on this origin can read it. Mitigations already in place: no
 * `dangerouslySetInnerHTML` anywhere in the dashboard (webhook payloads
 * and other untrusted strings are always rendered as text), and a CSP
 * is recommended for production deployments (see docs/12-DEVELOPMENT.md
 * "Dashboard"). Never sent anywhere but the `Authorization` header of
 * direct requests to Relay's own API — never logged, never put in a
 * URL, never sent to analytics.
 */

const STORAGE_KEY = 'relay.apiKey';

type Listener = (apiKey: string | null) => void;

const listeners = new Set<Listener>();

export function getApiKey(): string | null {
  try {
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    // sessionStorage can throw in locked-down browser contexts (private
    // mode with storage disabled, etc.) — treat as "not logged in"
    // rather than crashing the app.
    return null;
  }
}

export function setApiKey(key: string): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, key);
  } catch {
    // Best-effort; the in-memory listeners still fire so the current
    // tab keeps working for this session even if persistence failed.
  }
  for (const listener of listeners) listener(key);
}

export function clearApiKey(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
  for (const listener of listeners) listener(null);
}

export function subscribeApiKey(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
