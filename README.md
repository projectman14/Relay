# Relay

Self-hosted webhook gateway: ingest, durably persist, and reliably deliver
provider webhooks to configured HTTP destinations.

See [`docs/00-SYSTEM-OVERVIEW.md`](docs/00-SYSTEM-OVERVIEW.md) for the
one-page mental model, and [`docs/12-DEVELOPMENT.md`](docs/12-DEVELOPMENT.md)
for local setup.

```bash
pnpm install
cp .env.example .env
docker compose up -d
pnpm db:migrate
pnpm bootstrap    # creates the first project + API key — printed once, see docs/12-DEVELOPMENT.md "Bootstrap"
pnpm dev
```

## Developer quickstart: `relay listen`

Forward a Relay source's webhooks to a local server while you develop
against them, without configuring a public-facing destination:

```bash
relay listen <source-id> --forward-to http://localhost:3000/webhook
```

(From this repo before the CLI is published elsewhere:
`node packages/cli/dist/index.js listen <source-id> --forward-to ...` —
see [`docs/12-DEVELOPMENT.md`](docs/12-DEVELOPMENT.md) "CLI quickstart".)

```text
Webhook Provider
      |
      v
    Relay              <- durable ingest (docs/02-ARCHITECTURE.md)
      |
      v
  Durable DB            <- source of truth (ADR-001)
      |
      v
   WebSocket             <- live, best-effort notifications (ADR-012)
      |
      v
   relay CLI              <- filters to one source, fetches the
      |                       original payload via REST (ADR-013)
      v
 localhost app
```

The CLI is a plain, authenticated **consumer** of Relay's existing
WebSocket event stream and REST inspection API — it never introduces a
second delivery backend and never bypasses Relay's own delivery engine.
A few properties worth knowing before relying on it day to day:

- **Authentication**: the same management API key as everything else
  (`--api-key` or `RELAY_API_KEY`) — `Authorization: Bearer <key>` at the
  WebSocket upgrade. Never a query-parameter credential.
- **Filtering**: the WebSocket stream is project-scoped, not
  source-scoped; the CLI filters locally by the event's `sourceId`
  (docs/05-API.md "WebSocket" "Event schema"). A source needs at least
  one destination already configured for its webhooks to produce events
  at all (ADR-013).
- **Forwarding contract**: the exact original method, Content-Type, raw
  body (never re-parsed/re-serialized — this matters for signature
  verification), and safe headers are forwarded, plus
  `X-Relay-Event-Id`/`X-Relay-Delivery-Id`/`X-Relay-Source-Id`. Redirects
  from your local server are never followed.
- **Failure semantics**: the CLI is **not** the authoritative delivery
  system. A local forwarding failure (4xx/5xx/timeout/network error) is
  logged and counted — it is never reported back to Relay and never
  causes Relay's own retry machinery to do anything differently. Restart
  Relay, and the CLI keeps working the moment it reconnects; kill the
  CLI, and Relay's own delivery pipeline is completely unaffected.
- **Duplicate semantics**: best-effort, in-memory, single-process
  deduplication by webhook event ID (TTL + bounded size, reset on
  restart) — not exactly-once processing. See `packages/cli/src/
  dedup.ts`.
- **Reconnection**: exponential backoff with jitter, reset only after a
  connection stays open past a short stability window (so a flapping
  server can't force a tight reconnect loop), and clean shutdown on
  Ctrl+C.
- **Trust model**: `--forward-to` intentionally allows localhost/private
  addresses — this is a developer forwarding their own traffic to their
  own machine, not the server-side destination policy
  (docs/06-SECURITY.md "SSRF"). See ADR-013.

## Operator dashboard

A web dashboard for browsing delivery activity, inspecting deliveries and
attempts, replaying failed/dead deliveries, and managing API keys:

```bash
pnpm --filter @relay/web dev
```

Open the printed URL (default `http://localhost:5173`) and sign in with a
Relay management API key — the key printed by `pnpm bootstrap` works for
a fresh installation. See
[`docs/12-DEVELOPMENT.md`](docs/12-DEVELOPMENT.md) "Dashboard" for env
vars and local dev details, and
[ADR-014](docs/adr/014-operator-dashboard.md) for the architecture behind
it — it is a plain consumer of the existing REST/WebSocket API, never a
second implementation of the delivery engine.

Project instructions, invariants, and architecture boundaries live in
[`CLAUDE.md`](CLAUDE.md). Full documentation is indexed under
[`docs/`](docs/).
