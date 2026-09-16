/**
 * Dead Letter Queue listing — docs/04-DELIVERY-ENGINE.md "Dead letter
 * queue": a logical/operator view over `deliveries.status = 'dead'`, not
 * a second physical queue. See `@relay/db`'s `listDlqEntries` for the
 * bounded, keyset-paginated query.
 */

import { listDlqEntries, type RelayDb } from '@relay/db';
import type { Redis } from '@relay/redis';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import type { AuthRateLimitConfig } from '../auth.js';
import { errorEnvelope } from '../http-errors.js';
import type { ManagementMetrics } from '../management-metrics.js';
import { decodeCursor, encodeCursor } from '../pagination.js';
import { requireAuth } from '../require-auth.js';

export interface DlqRouteDependencies {
  db: RelayDb;
  redis: Redis;
  metrics: ManagementMetrics;
  authRateLimit: AuthRateLimitConfig;
}

const MAX_DLQ_PAGE_SIZE = 100;
const DEFAULT_DLQ_PAGE_SIZE = 20;

const dlqQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(MAX_DLQ_PAGE_SIZE).default(DEFAULT_DLQ_PAGE_SIZE),
  cursor: z.string().optional(),
  destinationId: z.string().uuid().optional(),
  sourceId: z.string().uuid().optional(),
  createdAfter: z.string().datetime().optional(),
  createdBefore: z.string().datetime().optional(),
});

interface DlqCursorShape {
  createdAt: string;
  id: string;
}

export function dlqPlugin(deps: DlqRouteDependencies): FastifyPluginAsync {
  // eslint-disable-next-line @typescript-eslint/require-await
  return async function plugin(instance) {
    instance.get<{ Querystring: unknown }>('/api/v1/dlq', async (request, reply) => {
      const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
      if (!auth) return;

      const query = dlqQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply
          .code(400)
          .send(errorEnvelope('VALIDATION_ERROR', 'invalid query parameters', request.id));
      }

      const rawCursor = decodeCursor<DlqCursorShape>(query.data.cursor);
      const cursor = rawCursor
        ? { createdAt: new Date(rawCursor.createdAt), id: rawCursor.id }
        : null;

      const entries = await listDlqEntries(deps.db, {
        projectId: auth.projectId,
        limit: query.data.limit,
        cursor,
        destinationId: query.data.destinationId,
        sourceId: query.data.sourceId,
        createdAfter: query.data.createdAfter ? new Date(query.data.createdAfter) : undefined,
        createdBefore: query.data.createdBefore ? new Date(query.data.createdBefore) : undefined,
      });

      deps.metrics.dlqEntriesTotal.inc(entries.length);

      const last = entries[entries.length - 1];
      const nextCursor =
        entries.length === query.data.limit && last
          ? encodeCursor({ createdAt: last.delivery.createdAt.toISOString(), id: last.delivery.id })
          : null;

      return {
        entries: entries.map((entry) => ({
          deliveryId: entry.delivery.id,
          eventId: entry.event.id,
          sourceId: entry.event.sourceId,
          destinationId: entry.destination.id,
          destinationName: entry.destination.name,
          destinationUrl: entry.destination.url,
          status: entry.delivery.status,
          attemptCount: entry.delivery.attemptCount,
          createdAt: entry.delivery.createdAt,
          completedAt: entry.delivery.completedAt,
          replayedFrom: entry.delivery.replayedFrom,
          lastAttempt: entry.lastAttempt
            ? {
                attemptNumber: entry.lastAttempt.attemptNumber,
                startedAt: entry.lastAttempt.startedAt,
                statusCode: entry.lastAttempt.statusCode,
                error: entry.lastAttempt.error,
              }
            : null,
        })),
        nextCursor,
      };
    });
  };
}
