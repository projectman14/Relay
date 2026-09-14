# CLAUDE.md

## Mission

Relay is a self-hosted webhook gateway. It receives inbound provider webhooks,
authenticates them, durably persists the event and intended deliveries, and
asynchronously delivers those events to configured HTTP destinations with
retries, isolation, inspection, and replay.

The canonical architecture lives in `docs/`. When implementation and docs
disagree, stop and surface the discrepancy instead of silently changing the
architecture.

## Source-of-truth hierarchy

1. Current repository code + passing tests describe implemented behavior.
2. `docs/` describes intended architecture and contracts.
3. `docs/adr/` explains why material architectural decisions exist.
4. Do not invent production guarantees that are not tested.

## Documentation

Read these on demand, not proactively — they're indexed here so you know
where to look, not to be preloaded every session.

- [System Overview](docs/00-SYSTEM-OVERVIEW.md) — one-page mental model
- [PRD](docs/01-PRD.md) — full requirements and scope
- [Architecture](docs/02-ARCHITECTURE.md) — system design and data flow
- [Data Model](docs/03-DATA-MODEL.md) — schema, entities, relationships
- [Delivery Engine](docs/04-DELIVERY-ENGINE.md) — scheduling, leasing, retries
- [API](docs/05-API.md) — endpoint contracts and request/response shapes
- [Security](docs/06-SECURITY.md) — threat model, auth, SSRF defenses
- [Testing](docs/07-TESTING.md) — test strategy and coverage expectations
- [Observability](docs/08-OBSERVABILITY.md) — logging, metrics, tracing
- [SLO/SLI](docs/09-SLO-SLI.md) — service-level objectives and indicators
- [Benchmarks](docs/10-BENCHMARKS.md) — measured performance, methodology
- [Operations](docs/11-OPERATIONS.md) — deployment, runbooks, incident response
- [Development](docs/12-DEVELOPMENT.md) — local setup and dev workflow
- [Architecture Review Checklist](docs/ARCHITECTURE-REVIEW-CHECKLIST.md)
- [ADRs](docs/adr/) — rationale for decisions referenced below (001–008)

Update the relevant doc after major milestones or architecture changes.
Use the `/update-docs-and-commit` slash command so docs stay in sync with code.

## Non-negotiable correctness invariants

- A successful ingest response means the event and all intended delivery rows
  were durably committed in PostgreSQL. — ADR-001
- PostgreSQL is the source of truth for durable Relay state. — ADR-001
- Redis is rebuildable scheduling/coordination state. — ADR-002
- A delivery is at-least-once, never exactly-once. — ADR-003
- A worker lease is ownership, not proof that an HTTP attempt happened.
- A worker crash must not permanently strand a delivery.
- A replay creates a new delivery and preserves original history. — ADR-007
- Deduplication is enforced by the database, not only by Redis.
- One destination must not monopolize global worker capacity. — ADR-005
- Raw request bytes are the canonical signed payload. — ADR-006

## Security invariants

- Never log credentials, signing secrets, cookies, authorization headers,
  or raw payloads by default.
- Never verify a webhook signature over parsed/re-serialized JSON.
- Enforce request size limits while reading the request.
- Never follow unvalidated redirects from destinations.
- Hosted/multi-tenant deployments must defend against SSRF and DNS rebinding;
  this is not required for the self-hosted MVP, where the operator is
  trusted to configure destination URLs. — see `docs/06-SECURITY.md`
- Management APIs require authenticated API credentials.
- Secrets persisted by Relay must be encrypted at rest where the deployment
  supports application-layer encryption.

## Architecture boundaries

`packages/core`
- Pure domain types and deterministic business rules.
- No Fastify, Drizzle, ioredis, browser APIs, or network clients.

`packages/db`
- PostgreSQL schema, migrations, transactions, and queries.

`packages/redis`
- Redis client, Lua scripts, scheduling, distributed coordination.

`packages/verify`
- Provider-specific signature verification over raw bytes.

`apps/api`
- HTTP/WebSocket transport, auth, validation, application orchestration.

`apps/worker`
- Scheduling, leasing, delivery execution, retry orchestration,
  reconciliation.

`apps/web`
- UI only; communicates through API/WebSocket.

`packages/cli`
- Public API client and local forwarding UX.

## Implementation discipline

Before adding a new dependency:
- explain why the existing stack cannot solve the problem;
- check whether it changes a core architecture decision;
- document a material decision in an ADR.

- Do not introduce BullMQ or another queue abstraction for the core
  scheduler. — ADR-004
- Do not replace database constraints with application-only checks.
- Do not use OFFSET pagination for event/attempt history. — ADR-008
- Prefer explicit application services over fat route handlers.

## Repository etiquette

**Branching**
- Always create a feature branch before starting major changes.
- Never commit directly to `main`.
- Branch naming: `feature/description` or `fix/description`.

**Workflow for major changes**
1. `git checkout -b feature/your-feature-name`
2. Develop and commit on the feature branch.
3. `git push -u origin feature/your-feature-name`
4. Open a PR into `main`.
5. Use `/update-docs-and-commit` for the commit so docs move with the code.

**Commits**
- Write clear messages describing the change, not just the file touched.
- Keep commits focused on a single change.

**Pull requests**
- Create a PR for every change to `main`; never force-push to `main`.
- Include a description of what changed and why.
- Link the relevant doc or ADR when the PR touches architecture.


## Testing discipline

Every new correctness rule needs a test.

Use:
- unit tests for pure domain logic;
- integration tests with real PostgreSQL/Redis for infrastructure semantics;
- E2E tests for full workflows;
- chaos tests for crash/failure guarantees;
- benchmarks for performance claims.

Never report benchmark numbers that were not actually measured.
