# ADR 014 — Operator Dashboard: Frontend Stack, Authentication Storage, and `GET /api/v1/deliveries`

## Status
Accepted

## Context
Relay needed a first production-quality web dashboard (`apps/web`) so an
operator can see live delivery activity, inspect deliveries/attempts/
payloads, browse the DLQ, replay eligible deliveries, and manage API keys,
without a second implementation of the delivery engine: PostgreSQL remains
the source of truth, Redis remains coordination infrastructure, the REST
API remains authoritative, and the WebSocket stream remains best-effort
notification (docs/02-ARCHITECTURE.md).

Several decisions in building this dashboard were architecturally material
enough to record here rather than leave implicit in code comments.

## Decisions

### 1. Frontend stack: Vite + React + TypeScript (not Next.js)
`apps/web` already existed before this PR as a Vite + React 18 +
TypeScript app (a placeholder inspector shell). Per the standing
instruction to use a project's existing frontend conventions when they
exist, the dashboard was built directly on this stack rather than
introducing Next.js. Added on top: `react-router-dom` (client-side
routing), `@tanstack/react-query` (server-state fetching/caching,
matching the "WS invalidates -> REST refetches" pattern below), and
Tailwind CSS v4 via `@tailwindcss/vite` (no PostCSS config file needed).
No new frontend framework was introduced.

### 2. A new backend endpoint: `GET /api/v1/deliveries`
Before this PR, `apps/api` had no way to list deliveries across every
status — only single-delivery lookup (`GET /api/v1/deliveries/:id`) and
the DLQ's dead-only list (`GET /api/v1/dlq`). The Deliveries page
requires exactly this. Rather than inventing a parallel query path, this
endpoint is a thin route over a generalized version of the DLQ's existing
query: `packages/db/src/queries/inspection.ts`'s `listDlqEntries` was
refactored into `listDeliveriesForProject` (accepting an optional
`status` filter plus the already-existing `destinationId`/`sourceId`/
`createdAfter`/`createdBefore`/cursor filters), with `listDlqEntries` now
a one-line wrapper calling it with `status: 'dead'`. Existing DLQ tests
were re-run unchanged after the refactor to confirm behavior parity
before adding new tests.

Pagination is keyset-based on `(createdAt, id)` DESC (newest first) via
opaque cursor — the exact same convention as `GET /api/v1/dlq` and every
other list endpoint (ADR-008). `?limit` is capped at 100 (default 20).
This is the only new backend endpoint this PR adds; every other dashboard
page consumes existing, unchanged API surface (`GET /api/v1/deliveries/
:id`, `.../attempts`, `.../payload`, `POST .../replay`, `GET /api/v1/dlq`,
the full `/api/v1/api-keys` lifecycle, `GET /api/v1/events/stream`).

### 3. Dashboard authentication: reuse the management API key, store it in `sessionStorage`
The dashboard has no separate login system — it authenticates exactly
like any other management API client, via the operator's own Relay API
key (ADR-010/011), sent as `Authorization: Bearer <key>` on every REST
call. No new credential type, no server-issued session, no cookie.

Because there is no server session to hold the credential between page
loads, the raw key has to live somewhere in the browser. The dashboard
uses `sessionStorage` (`apps/web/src/auth/apiKeyStore.ts`), not
`localStorage`: it is scoped to the tab (cleared on tab close, never
shared across tabs/windows, never sent automatically to any origin).
This is a real trade-off — any XSS on this origin can still read it —
mitigated by never using `dangerouslySetInnerHTML` anywhere in the
dashboard (webhook payloads, response bodies, headers, and all other
untrusted strings are always rendered as text) and by recommending a CSP
for production deployments (docs/12-DEVELOPMENT.md). The key is never put
in a URL or query string, never logged, and a `401` response from any
call clears it immediately (`apps/web/src/api/client.ts`), so an
expired/revoked key never lingers client-side.

### 4. WebSocket in the browser: first-message auth only, optimistic "live" status
A native browser `WebSocket` cannot set an `Authorization` header, so the
dashboard exclusively uses ADR-012's existing first-message auth fallback
(`{"type":"auth","token":"<key>"}` as the first frame after connect) —
never a query-parameter credential, and never a new protocol. Reconnection
mirrors `packages/cli/src/ws-client.ts`'s design from ADR-013: full-jitter
exponential backoff, capped, with the backoff counter reset only after a
connection holds open past a stability window (never reset the instant a
connection opens, or a flapping server gets hammered at the base delay
forever).

The server sends no explicit auth-acknowledgement frame, so the
connection-status indicator (Live / Reconnecting / Offline) reports `live`
optimistically as soon as the socket opens and the auth message is sent,
rather than waiting for a first delivery event (which might not arrive
for a while on a quiet project, leaving the UI stuck showing
"Reconnecting" despite being fine). A rejected credential closes the
connection almost immediately (server code `4401`), which surfaces as a
brief flicker to "Reconnecting" rather than a false "Live".

Every WebSocket event only invalidates the relevant React Query cache
entries (`apps/web/src/ws/useEventStream.ts`); the UI always re-fetches
and renders from the REST response, never from the WebSocket payload
itself. The dashboard remains fully usable via REST alone when the socket
is down.

### 5. Same-origin via dev-server proxy, not CORS
Rather than adding CORS configuration to `apps/api` (a backend
security-surface change), Vite's dev server proxies `/api/*` (including
the WebSocket upgrade, `ws: true`) to the API. The dashboard is
same-origin in local dev, and is expected to be deployed the same way in
production — behind a reverse proxy that serves the built dashboard and
the API from the same origin. No `apps/api` code changed for this.

## Consequences
- Frontend and backend stay decoupled through the same REST/WebSocket
  contract every other client (CLI, curl, a future integration) already
  uses — the dashboard has no special access.
- `GET /api/v1/deliveries` is now part of the documented API surface
  (docs/05-API.md) and must be maintained like any other endpoint.
- The `sessionStorage` trade-off means a page reload does not require
  re-entering the key (same tab), but opening the dashboard in a new tab
  does — an accepted UX cost for the security benefit over
  `localStorage`.
- No frontend integration tests run against a real `apps/api` server in
  this PR: `apps/api`'s `package.json` `main` points to a side-effecting
  server-bootstrap entrypoint with no exported, reusable `buildApp`, and
  adding one was judged out of proportion for this change. Frontend tests
  use component/unit tests against a mocked `fetch`; a full manual
  end-to-end smoke test against a real running system was performed
  before merge instead.
