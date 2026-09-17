# ADR 015 — Source & Destination Management API

## Status
Accepted

## Context
`docs/05-API.md` has documented `GET/POST/PATCH/DELETE /api/v1/sources`
and `/api/v1/destinations` since the original API-contract PR, but neither
was ever implemented — `apps/api/src/` had no `sources/` or
`destinations/` route directory, and `packages/db/src/queries/
sources.ts`/`destinations.ts` only exposed the internal, read-only
functions ingestion and the worker's routing/admission logic needed
(`findSourceById`, `isSourceExpired`, `listActiveDestinationsForSource`,
`updateDestinationCircuitState`). PRD §4 (MVP scope) explicitly lists
"source configuration" as required scope. Until this PR, the only way to
get a source or destination into the system at all was a direct database
insert — there was no product-facing path to onboard a webhook source.

This PR completes that gap: full project-scoped CRUD for both resources,
following the exact patterns already established by the API-key lifecycle
PR (ADR-011) — Zod validation, `requireAuth`, opaque keyset cursors
(ADR-008), and the "not found OR not yours" uniform-404 rule used
throughout the codebase.

## Decisions

### 1. Soft-delete semantics — no new schema, no real SQL delete
Every foreign key in `packages/db/src/schema.ts` is declared `ON DELETE
RESTRICT` (`events.source_id`, `destinations.source_id`,
`deliveries.destination_id`, and so on). A literal `DELETE FROM sources`
or `DELETE FROM destinations` would therefore fail with a foreign-key
violation the moment the resource has ever actually been used — exactly
the case an operator is most likely to want to delete.

`DELETE /api/v1/sources/:id` instead sets `expires_at = now()`, and
`DELETE /api/v1/destinations/:id` sets `disabled_at = now()`. Both columns
already existed in the schema from the original database-foundation PR —
**no migration was needed for this PR at all**. Both are already the
authoritative columns their respective read paths already consult:
`isSourceExpired` (ingestion's existing source-validity check) and
`listActiveDestinationsForSource` (the worker's existing destination-
routing lookup, which already excludes `disabled_at IS NOT NULL` rows).
Soft-deleting a resource with real event/delivery/attempt history
therefore succeeds cleanly and that history is left completely untouched
— proven directly by a dedicated regression test in both
`packages/db/src/queries/destinations.test.ts` and each route's
`route.integration.test.ts`.

`PATCH` on a destination also accepts `disabledAt` directly (including
explicit `null` to re-enable), and `PATCH` on a source accepts `expiresAt`
(including explicit `null` to clear it) — the same soft-delete columns are
the general-purpose lifecycle mechanism, not a one-way action.

### 2. Destination URL validation — well-formedness only, no SSRF blocking
`docs/06-SECURITY.md` "SSRF" is explicit: the self-hosted MVP treats the
operator holding a management API credential as trusted to configure
legitimate destination URLs, and "does not require default SSRF blocking
... URL well-formedness validation is still recommended." This PR
implements exactly that boundary: `apps/api/src/destinations/
url-validation.ts` rejects malformed URLs, non-`http(s)` schemes, embedded
credentials, and fragments, but deliberately does **not** reject
loopback/private-range/link-local/cloud-metadata addresses, and performs
no DNS-rebinding defense. This mirrors `packages/cli/src/
url-validation.ts`'s `--forward-to` validator exactly (reimplemented
locally rather than imported, since `apps/api` does not depend on
`packages/cli` — CLAUDE.md "Architecture boundaries").

**This is explicitly a self-hosted-MVP-only decision.** A hosted/
multi-tenant deployment, where destination URLs may be configured by a
less-trusted party, must add the full SSRF policy from
`docs/06-SECURITY.md` — loopback/RFC1918/link-local/cloud-metadata
rejection and redirect-target validation — as a separate, explicit piece
of work before exposing destination configuration to untrusted users.

### 3. Live destination configuration — no cache, no new coordination
`apps/worker/src/execution/destination-admission.ts` loads a delivery's
destination row fresh from PostgreSQL on every attempt (via
`loadDeliveryExecutionContext`) — it is never cached, and `AdmissionDestination`
(`Pick<DestinationRow, 'id' | 'maxConcurrency' | 'rateLimitRps'>`) is
constructed directly from that live row. A `PATCH` here that changes
`maxConcurrency`/`rateLimitRps` therefore takes effect on the very next
admission check, with zero additional plumbing. This PR introduces no
cache-invalidation mechanism and no new Redis coordination, because none
is needed — confirmed by inspection of the existing worker code before
writing a single line of this PR, not assumed.

### 4. Disable/re-enable does not reset Redis circuit-breaker/rate-limit state
Disabling a destination (`disabled_at`) only affects routing
(`listActiveDestinationsForSource` excludes it from new-delivery
destination selection). It deliberately does **not** reach into
`packages/redis`'s destination circuit-breaker or rate-limiter state
(ADR-009) to reset it — that state is already TTL-bounded and self-heals
on its own schedule. Re-enabling a destination (clearing `disabled_at`)
resumes it exactly where its existing Redis-coordinated admission state
already was, rather than starting from an artificially "clean" slate this
PR would have to invent semantics for. This keeps the PR's boundary
clean: **CRUD only, no new Redis coordination** — consistent with the
explicit scope constraint this PR was built under.

### 5. Project bootstrap remains outside this API
There is still no `/api/v1/projects` endpoint, and this PR does not add
one. ADR-010's "Consequences" section already established the precedent
this continues: *"Direct database provisioning remains possible"* for
whatever bootstrap step precedes self-service management — the same
pattern already used to create the very first project and API key. Adding
self-service project creation is a distinct, larger decision (multi-
tenancy boundaries, who's allowed to create a project) that this PR does
not make.

## Consequences
- No new environment variable, no new schema migration — this PR reuses
  `ENCRYPTION_KEY` (already required, already used by ingestion's
  decrypt path) and the existing `expires_at`/`disabled_at` columns.
- `encryptSecret` (`apps/api/src/secrets.ts`) gets its first production
  caller in this PR — previously only `decryptSecret` was used
  (ingestion). The two sides of the same mechanism are now both
  exercised in production code, not just in tests.
- Cross-project `sourceId` assignment on destination create/update is
  rejected with `422 SOURCE_NOT_FOUND` (not `404`), inside the same
  database transaction as the write — a destination can never be created
  or updated with a `sourceId` pointing at another project's source,
  and the message never reveals whether that ID exists in another
  project or doesn't exist at all.
- No new Prometheus metrics were added. The task scope explicitly called
  for avoiding metrics unless an established convention makes them
  clearly necessary; unlike authentication failures (a security-relevant
  signal with no other visibility), source/destination CRUD has no
  existing SLO/alert depending on it, so none were added — revisit if a
  concrete operational need emerges.
- Neither `sources` nor `destinations` gained a `(project_id, created_at)`
  index in this PR (unlike `api_keys`, which has one) — the task
  explicitly ruled out a new migration. Listing is still correctly
  keyset-paginated and bounded; it is a sequential scan filtered by
  `project_id` rather than an index range scan. Acceptable for the
  expected small number of sources/destinations per self-hosted project;
  worth revisiting with a proper migration if that assumption stops
  holding.
