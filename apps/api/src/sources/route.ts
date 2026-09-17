/**
 * Source management — docs/05-API.md "Sources" (ADR-015): create, list,
 * get, update, soft-delete. Every route requires an authenticated API
 * key and is scoped to the caller's own authenticated project — the
 * request body can never specify `projectId` as an authorization
 * mechanism (docs/06-SECURITY.md "Authorization"), mirroring
 * `apps/api/src/api-keys/route.ts`'s established pattern.
 *
 * `DELETE` never issues a real SQL delete. It sets `expiresAt = now`,
 * reusing the column ingestion already consults via `isSourceExpired` —
 * see ADR-015 for why (every FK referencing `sources.id` is `ON DELETE
 * RESTRICT`, so a real delete would fail once the source has ever
 * received an event).
 *
 * `provider` is validated against `@relay/verify`'s `SUPPORTED_PROVIDERS`
 * on both create and update — a value with no implemented verifier
 * (e.g. `"stripe"`) is rejected here with the ordinary `VALIDATION_ERROR`
 * shape, rather than being accepted and only failing every subsequent
 * webhook at ingest time with an opaque `unverifiable_provider` 500.
 */

import {
  createSource,
  expireSource,
  findSourceForProject,
  listSourcesForProject,
  updateSource,
  type RelayDb,
  type SourceRow,
} from '@relay/db';
import type { Redis } from '@relay/redis';
import { SUPPORTED_PROVIDERS } from '@relay/verify';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import type { AuthRateLimitConfig } from '../auth.js';
import { errorEnvelope } from '../http-errors.js';
import type { ManagementMetrics } from '../management-metrics.js';
import { decodeCursor, encodeCursor } from '../pagination.js';
import { requireAuth } from '../require-auth.js';
import { encryptSecret } from '../secrets.js';

export interface SourcesRouteDependencies {
  db: RelayDb;
  redis: Redis;
  metrics: ManagementMetrics;
  authRateLimit: AuthRateLimitConfig;
  encryptionKey: string;
}

const MAX_LIST_PAGE_SIZE = 100;
const DEFAULT_LIST_PAGE_SIZE = 20;

/** Rejects any provider without an implemented verifier — see this
 * module's doc comment. `SUPPORTED_PROVIDERS` is non-empty by
 * construction (`@relay/verify`), so this cast is safe; it exists only
 * because `z.enum` requires a `[string, ...string[]]` tuple type that
 * `readonly string[]` doesn't structurally satisfy. */
const providerSchema = z.enum([...SUPPORTED_PROVIDERS] as [string, ...string[]]);

const createBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  provider: providerSchema,
  signingSecret: z.string().min(1).max(1000).optional(),
  expiresAt: z.string().datetime().optional(),
});

const updateBodySchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    provider: providerSchema.optional(),
    signingSecret: z.string().min(1).max(1000).optional(),
    // Explicit `null` clears the expiration; omitted leaves it unchanged.
    expiresAt: z.string().datetime().nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: 'request body must not be empty' });

const listQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(MAX_LIST_PAGE_SIZE).default(DEFAULT_LIST_PAGE_SIZE),
  cursor: z.string().optional(),
});

interface SourceParams {
  sourceId: string;
}

/** Metadata only — never `signingSecretCiphertext`, never the plaintext
 * secret (docs/05-API.md "Sources": "Creation should not repeatedly
 * return plaintext secrets"). */
function serializeSource(source: SourceRow) {
  return {
    id: source.id,
    name: source.name,
    provider: source.provider,
    createdAt: source.createdAt,
    expiresAt: source.expiresAt,
  };
}

export function sourcesPlugin(deps: SourcesRouteDependencies): FastifyPluginAsync {
  // eslint-disable-next-line @typescript-eslint/require-await
  return async function plugin(instance) {
    instance.post('/api/v1/sources', async (request, reply) => {
      const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
      if (!auth) return;

      const body = createBodySchema.safeParse(request.body);
      if (!body.success) {
        return reply
          .code(400)
          .send(errorEnvelope('VALIDATION_ERROR', 'invalid request body', request.id));
      }

      const signingSecretCiphertext = body.data.signingSecret
        ? encryptSecret(body.data.signingSecret, deps.encryptionKey)
        : null;

      const created = await createSource(deps.db, {
        projectId: auth.projectId,
        name: body.data.name,
        provider: body.data.provider,
        signingSecretCiphertext,
        expiresAt: body.data.expiresAt ? new Date(body.data.expiresAt) : null,
      });

      // Audit log: action/outcome/actor/subject — never the secret or its
      // ciphertext (docs/06-SECURITY.md "Logging").
      request.log.info(
        {
          action: 'source.create',
          outcome: 'success',
          sourceId: created.id,
          projectId: auth.projectId,
          actorApiKeyId: auth.apiKeyId,
        },
        'source created',
      );

      return reply.code(201).send(serializeSource(created));
    });

    instance.get<{ Querystring: unknown }>('/api/v1/sources', async (request, reply) => {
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

      const sources = await listSourcesForProject(deps.db, {
        projectId: auth.projectId,
        limit: query.data.limit,
        cursor,
      });

      const last = sources[sources.length - 1];
      const nextCursor =
        sources.length === query.data.limit && last
          ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id })
          : null;

      return { sources: sources.map(serializeSource), nextCursor };
    });

    instance.get<{ Params: SourceParams }>('/api/v1/sources/:sourceId', async (request, reply) => {
      const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
      if (!auth) return;

      const source = await findSourceForProject(deps.db, {
        sourceId: request.params.sourceId,
        projectId: auth.projectId,
      });
      if (!source) {
        return reply.code(404).send(errorEnvelope('NOT_FOUND', 'source not found', request.id));
      }

      return serializeSource(source);
    });

    instance.patch<{ Params: SourceParams }>(
      '/api/v1/sources/:sourceId',
      async (request, reply) => {
        const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
        if (!auth) return;

        const body = updateBodySchema.safeParse(request.body);
        if (!body.success) {
          return reply
            .code(400)
            .send(errorEnvelope('VALIDATION_ERROR', 'invalid request body', request.id));
        }

        const updated = await updateSource(deps.db, {
          sourceId: request.params.sourceId,
          projectId: auth.projectId,
          name: body.data.name,
          provider: body.data.provider,
          signingSecretCiphertext: body.data.signingSecret
            ? encryptSecret(body.data.signingSecret, deps.encryptionKey)
            : undefined,
          expiresAt:
            body.data.expiresAt === undefined
              ? undefined
              : body.data.expiresAt === null
                ? null
                : new Date(body.data.expiresAt),
        });
        if (!updated) {
          return reply.code(404).send(errorEnvelope('NOT_FOUND', 'source not found', request.id));
        }

        request.log.info(
          {
            action: 'source.update',
            outcome: 'success',
            sourceId: updated.id,
            projectId: auth.projectId,
            actorApiKeyId: auth.apiKeyId,
          },
          'source updated',
        );

        return serializeSource(updated);
      },
    );

    instance.delete<{ Params: SourceParams }>(
      '/api/v1/sources/:sourceId',
      async (request, reply) => {
        const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
        if (!auth) return;

        const expired = await expireSource(deps.db, {
          sourceId: request.params.sourceId,
          projectId: auth.projectId,
          now: new Date(),
        });
        if (!expired) {
          return reply.code(404).send(errorEnvelope('NOT_FOUND', 'source not found', request.id));
        }

        request.log.info(
          {
            action: 'source.delete',
            outcome: 'success',
            sourceId: expired.id,
            projectId: auth.projectId,
            actorApiKeyId: auth.apiKeyId,
          },
          'source soft-deleted (expired)',
        );

        return serializeSource(expired);
      },
    );
  };
}
