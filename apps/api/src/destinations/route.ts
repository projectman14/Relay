/**
 * Destination management — docs/05-API.md "Destinations" (ADR-015):
 * create, list, get, update, soft-delete. Every route requires an
 * authenticated API key and is scoped to the caller's own authenticated
 * project, mirroring `apps/api/src/sources/route.ts` and
 * `apps/api/src/api-keys/route.ts`'s established pattern.
 *
 * `DELETE` never issues a real SQL delete. It sets `disabledAt = now`,
 * reusing the column `listActiveDestinationsForSource` (the worker's
 * routing lookup) already excludes from routing and the column execution
 * already treats as authoritative — see ADR-015 for why (every FK
 * referencing `destinations.id` is `ON DELETE RESTRICT`, so a real
 * delete would fail once the destination has ever received a delivery).
 *
 * A destination's `maxConcurrency`/`rateLimitRps` are loaded fresh from
 * PostgreSQL by the worker on every delivery attempt
 * (`apps/worker/src/execution/destination-admission.ts` — never cached),
 * so a `PATCH` here takes effect on the very next admission check with no
 * additional coordination (ADR-015) — this PR intentionally introduces no
 * Redis coordination of its own.
 */

import {
  createDestination,
  disableDestination,
  findDestinationForProject,
  listDestinationsForProject,
  updateDestination,
  type DestinationRow,
  type RelayDb,
} from '@relay/db';
import type { Redis } from '@relay/redis';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import type { AuthRateLimitConfig } from '../auth.js';
import { errorEnvelope } from '../http-errors.js';
import type { ManagementMetrics } from '../management-metrics.js';
import { decodeCursor, encodeCursor } from '../pagination.js';
import { requireAuth } from '../require-auth.js';
import { encryptSecret } from '../secrets.js';
import { validateDestinationUrl } from './url-validation.js';

export interface DestinationsRouteDependencies {
  db: RelayDb;
  redis: Redis;
  metrics: ManagementMetrics;
  authRateLimit: AuthRateLimitConfig;
  encryptionKey: string;
}

const MAX_LIST_PAGE_SIZE = 100;
const DEFAULT_LIST_PAGE_SIZE = 20;

const urlSchema = z.string().refine((value) => validateDestinationUrl(value) !== null, {
  message: 'must be a well-formed http:// or https:// URL with no embedded credentials or fragment',
});

const retryPolicySchema = z.record(z.unknown());

const createBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  type: z.string().trim().min(1).max(50).optional(),
  url: urlSchema,
  sourceId: z.string().uuid().optional(),
  signingSecret: z.string().min(1).max(1000),
  maxConcurrency: z.coerce.number().int().positive().optional(),
  rateLimitRps: z.coerce.number().int().positive().optional(),
  retryPolicy: retryPolicySchema.optional(),
});

const updateBodySchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    url: urlSchema.optional(),
    maxConcurrency: z.coerce.number().int().positive().optional(),
    // Explicit `null` clears the rate limit; omitted leaves it unchanged.
    rateLimitRps: z.coerce.number().int().positive().nullable().optional(),
    retryPolicy: retryPolicySchema.optional(),
    // Explicit `null` unscopes the destination back to "any source in
    // the project"; omitted leaves it unchanged.
    sourceId: z.string().uuid().nullable().optional(),
    // Explicit `null` re-enables a soft-deleted destination; omitted
    // leaves it unchanged.
    disabledAt: z.string().datetime().nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: 'request body must not be empty' });

const listQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(MAX_LIST_PAGE_SIZE).default(DEFAULT_LIST_PAGE_SIZE),
  cursor: z.string().optional(),
  sourceId: z.string().uuid().optional(),
});

interface DestinationParams {
  destinationId: string;
}

/** Metadata only — never `signingSecretCiphertext`, never the plaintext
 * secret. */
function serializeDestination(destination: DestinationRow) {
  return {
    id: destination.id,
    name: destination.name,
    type: destination.type,
    url: destination.url,
    sourceId: destination.sourceId,
    maxConcurrency: destination.maxConcurrency,
    rateLimitRps: destination.rateLimitRps,
    retryPolicy: destination.retryPolicy,
    circuitState: destination.circuitState,
    disabledAt: destination.disabledAt,
    createdAt: destination.createdAt,
  };
}

export function destinationsPlugin(deps: DestinationsRouteDependencies): FastifyPluginAsync {
  // eslint-disable-next-line @typescript-eslint/require-await
  return async function plugin(instance) {
    instance.post('/api/v1/destinations', async (request, reply) => {
      const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
      if (!auth) return;

      const body = createBodySchema.safeParse(request.body);
      if (!body.success) {
        return reply
          .code(400)
          .send(errorEnvelope('VALIDATION_ERROR', 'invalid request body', request.id));
      }

      const result = await createDestination(deps.db, {
        projectId: auth.projectId,
        name: body.data.name,
        type: body.data.type,
        url: body.data.url,
        sourceId: body.data.sourceId,
        signingSecretCiphertext: encryptSecret(body.data.signingSecret, deps.encryptionKey),
        maxConcurrency: body.data.maxConcurrency,
        rateLimitRps: body.data.rateLimitRps,
        retryPolicy: body.data.retryPolicy,
      });

      if (result.outcome === 'source_not_found') {
        return reply
          .code(422)
          .send(
            errorEnvelope(
              'SOURCE_NOT_FOUND',
              'sourceId does not refer to a source in this project',
              request.id,
            ),
          );
      }

      request.log.info(
        {
          action: 'destination.create',
          outcome: 'success',
          destinationId: result.destination.id,
          projectId: auth.projectId,
          actorApiKeyId: auth.apiKeyId,
        },
        'destination created',
      );

      return reply.code(201).send(serializeDestination(result.destination));
    });

    instance.get<{ Querystring: unknown }>('/api/v1/destinations', async (request, reply) => {
      const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
      if (!auth) return;

      const query = listQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply
          .code(400)
          .send(errorEnvelope('VALIDATION_ERROR', 'invalid query parameters', request.id));
      }

      const rawCursor = decodeCursor<{ createdAt: string; id: string }>(query.data.cursor);
      const cursor = rawCursor
        ? { createdAt: new Date(rawCursor.createdAt), id: rawCursor.id }
        : null;

      const destinations = await listDestinationsForProject(deps.db, {
        projectId: auth.projectId,
        limit: query.data.limit,
        cursor,
        sourceId: query.data.sourceId,
      });

      const last = destinations[destinations.length - 1];
      const nextCursor =
        destinations.length === query.data.limit && last
          ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id })
          : null;

      return { destinations: destinations.map(serializeDestination), nextCursor };
    });

    instance.get<{ Params: DestinationParams }>(
      '/api/v1/destinations/:destinationId',
      async (request, reply) => {
        const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
        if (!auth) return;

        const destination = await findDestinationForProject(deps.db, {
          destinationId: request.params.destinationId,
          projectId: auth.projectId,
        });
        if (!destination) {
          return reply
            .code(404)
            .send(errorEnvelope('NOT_FOUND', 'destination not found', request.id));
        }

        return serializeDestination(destination);
      },
    );

    instance.patch<{ Params: DestinationParams }>(
      '/api/v1/destinations/:destinationId',
      async (request, reply) => {
        const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
        if (!auth) return;

        const body = updateBodySchema.safeParse(request.body);
        if (!body.success) {
          return reply
            .code(400)
            .send(errorEnvelope('VALIDATION_ERROR', 'invalid request body', request.id));
        }

        const result = await updateDestination(deps.db, {
          destinationId: request.params.destinationId,
          projectId: auth.projectId,
          name: body.data.name,
          url: body.data.url,
          maxConcurrency: body.data.maxConcurrency,
          rateLimitRps: body.data.rateLimitRps,
          retryPolicy: body.data.retryPolicy,
          sourceId: body.data.sourceId,
          disabledAt:
            body.data.disabledAt === undefined
              ? undefined
              : body.data.disabledAt === null
                ? null
                : new Date(body.data.disabledAt),
        });

        if (result.outcome === 'not_found') {
          return reply
            .code(404)
            .send(errorEnvelope('NOT_FOUND', 'destination not found', request.id));
        }
        if (result.outcome === 'source_not_found') {
          return reply
            .code(422)
            .send(
              errorEnvelope(
                'SOURCE_NOT_FOUND',
                'sourceId does not refer to a source in this project',
                request.id,
              ),
            );
        }

        request.log.info(
          {
            action: 'destination.update',
            outcome: 'success',
            destinationId: result.destination.id,
            projectId: auth.projectId,
            actorApiKeyId: auth.apiKeyId,
          },
          'destination updated',
        );

        return serializeDestination(result.destination);
      },
    );

    instance.delete<{ Params: DestinationParams }>(
      '/api/v1/destinations/:destinationId',
      async (request, reply) => {
        const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
        if (!auth) return;

        const disabled = await disableDestination(deps.db, {
          destinationId: request.params.destinationId,
          projectId: auth.projectId,
          now: new Date(),
        });
        if (!disabled) {
          return reply
            .code(404)
            .send(errorEnvelope('NOT_FOUND', 'destination not found', request.id));
        }

        request.log.info(
          {
            action: 'destination.delete',
            outcome: 'success',
            destinationId: disabled.id,
            projectId: auth.projectId,
            actorApiKeyId: auth.apiKeyId,
          },
          'destination soft-deleted (disabled)',
        );

        return serializeDestination(disabled);
      },
    );
  };
}
