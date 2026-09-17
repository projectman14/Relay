/**
 * Event inspection — docs/05-API.md "Events". Read-only: list, get, and
 * raw payload retrieval. Every route requires an authenticated API key
 * and is scoped to the caller's own authenticated project, mirroring
 * `apps/api/src/deliveries/route.ts`/`sources/route.ts`/
 * `destinations/route.ts`'s established pattern — the request can never
 * specify `projectId` as an authorization mechanism.
 *
 * This closes a real inspectability gap: an event ingested for a source
 * with no currently-configured destinations gets zero delivery rows
 * (`packages/db/src/queries/ingest.test.ts` "creates the event with zero
 * deliveries when there are no destinations"), and until this file
 * existed, such an event's payload was unreachable through any API —
 * `GET /api/v1/deliveries/:id/payload` is keyed by a delivery ID that
 * doesn't exist for it. `GET /api/v1/events/:id/payload` queries the
 * event directly, so it has no such dependency.
 *
 * `destinationId`/`deliveryStatus` on the list endpoint are
 * delivery-based filters ("this event has at least one delivery
 * matching X"), not properties of the event itself — see
 * `packages/db/src/queries/events.ts`'s `ListEventsInput` doc comment
 * and docs/05-API.md "Events" for the full semantics.
 *
 * Explicitly NOT implemented here (out of scope for this PR):
 * event-level replay (`POST /api/v1/events/:id/replay`), event creation/
 * mutation/deletion.
 */

import {
  findEventForProject,
  getEventPayload,
  listEventsForProject,
  type RelayDb,
} from '@relay/db';
import type { Redis } from '@relay/redis';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import type { AuthRateLimitConfig } from '../auth.js';
import { errorEnvelope } from '../http-errors.js';
import type { ManagementMetrics } from '../management-metrics.js';
import { decodeCursor, encodeCursor } from '../pagination.js';
import { redactSensitiveHeaders } from '../redact.js';
import { requireAuth } from '../require-auth.js';

export interface EventsRouteDependencies {
  db: RelayDb;
  redis: Redis;
  metrics: ManagementMetrics;
  authRateLimit: AuthRateLimitConfig;
}

const MAX_LIST_PAGE_SIZE = 100;
const DEFAULT_LIST_PAGE_SIZE = 20;

/** Mirrors `deliveries_status_valid` (packages/db/src/schema.ts) — the
 * only statuses the database itself allows. Duplicated locally rather
 * than imported, matching `apps/api/src/deliveries/route.ts`'s own
 * existing convention (no shared status-list module exists). */
const DELIVERY_STATUSES = [
  'pending',
  'in_flight',
  'succeeded',
  'failed',
  'dead',
  'paused',
] as const;

const listQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(MAX_LIST_PAGE_SIZE).default(DEFAULT_LIST_PAGE_SIZE),
  cursor: z.string().optional(),
  sourceId: z.string().uuid().optional(),
  destinationId: z.string().uuid().optional(),
  deliveryStatus: z.enum(DELIVERY_STATUSES).optional(),
  dedupKey: z.string().optional(),
  receivedAfter: z.string().datetime().optional(),
  receivedBefore: z.string().datetime().optional(),
});

interface EventListCursorShape {
  receivedAt: string;
  id: string;
}

interface EventParams {
  eventId: string;
}

/** Summary shape for the list endpoint — never `headers`, never `body`,
 * never delivery attempts (docs/05-API.md "Events"). */
function serializeEventSummary(event: {
  id: string;
  sourceId: string;
  receivedAt: Date;
  method: string;
  contentType: string | null;
  bodySize: number;
  signatureValid: boolean | null;
  dedupKey: string | null;
}) {
  return {
    id: event.id,
    sourceId: event.sourceId,
    receivedAt: event.receivedAt,
    method: event.method,
    contentType: event.contentType,
    bodySize: event.bodySize,
    signatureValid: event.signatureValid,
    dedupKey: event.dedupKey,
  };
}

export function eventsPlugin(deps: EventsRouteDependencies): FastifyPluginAsync {
  // eslint-disable-next-line @typescript-eslint/require-await
  return async function plugin(instance) {
    instance.get<{ Querystring: unknown }>('/api/v1/events', async (request, reply) => {
      const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
      if (!auth) return;

      const query = listQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply
          .code(400)
          .send(errorEnvelope('VALIDATION_ERROR', 'invalid query parameters', request.id));
      }

      const rawCursor = decodeCursor<EventListCursorShape>(query.data.cursor);
      const cursor = rawCursor
        ? { receivedAt: new Date(rawCursor.receivedAt), id: rawCursor.id }
        : null;

      const fetched = await listEventsForProject(deps.db, {
        projectId: auth.projectId,
        limit: query.data.limit,
        cursor,
        sourceId: query.data.sourceId,
        destinationId: query.data.destinationId,
        deliveryStatus: query.data.deliveryStatus,
        dedupKey: query.data.dedupKey,
        receivedAfter: query.data.receivedAfter ? new Date(query.data.receivedAfter) : undefined,
        receivedBefore: query.data.receivedBefore ? new Date(query.data.receivedBefore) : undefined,
      });

      // `listEventsForProject` over-fetches by one row so this decision
      // reflects genuine "more exist," not the equal-to-limit heuristic
      // used elsewhere in this codebase.
      const hasMore = fetched.length > query.data.limit;
      const page = hasMore ? fetched.slice(0, query.data.limit) : fetched;
      const last = page[page.length - 1];
      const nextCursor =
        hasMore && last
          ? encodeCursor({ receivedAt: last.receivedAt.toISOString(), id: last.id })
          : null;

      return { events: page.map(serializeEventSummary), nextCursor };
    });

    instance.get<{ Params: EventParams }>('/api/v1/events/:eventId', async (request, reply) => {
      const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
      if (!auth) return;

      const detail = await findEventForProject(deps.db, {
        eventId: request.params.eventId,
        projectId: auth.projectId,
      });
      if (!detail) {
        return reply.code(404).send(errorEnvelope('NOT_FOUND', 'event not found', request.id));
      }

      return {
        id: detail.event.id,
        sourceId: detail.event.sourceId,
        receivedAt: detail.event.receivedAt,
        method: detail.event.method,
        contentType: detail.event.contentType,
        bodySize: detail.event.bodySize,
        signatureValid: detail.event.signatureValid,
        dedupKey: detail.event.dedupKey,
        headers: redactSensitiveHeaders(detail.event.headers),
        // Always null in the current ingestion implementation — never
        // derived/parsed here. Preserved as-is rather than introducing
        // parsing functionality this PR is explicitly not scoped to add.
        parsed: detail.event.parsed,
        deliveries: detail.deliveries,
      };
    });

    instance.get<{ Params: EventParams }>(
      '/api/v1/events/:eventId/payload',
      async (request, reply) => {
        const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
        if (!auth) return;

        const payload = await getEventPayload(deps.db, {
          eventId: request.params.eventId,
          projectId: auth.projectId,
        });
        if (!payload) {
          return reply.code(404).send(errorEnvelope('NOT_FOUND', 'event not found', request.id));
        }

        reply.type(payload.contentType ?? 'application/octet-stream');
        return reply.send(payload.body);
      },
    );
  };
}
