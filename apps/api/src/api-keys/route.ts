/**
 * API-key lifecycle — docs/05-API.md "API keys" (ADR-011): create, list,
 * revoke, rotate. Every route requires an authenticated API key and is
 * scoped to the caller's own authenticated project — the request body
 * can never specify `projectId` as an authorization mechanism
 * (docs/06-SECURITY.md "Authorization").
 *
 * ## Key management authorization
 *
 * Any currently-authenticated management key for a project can create,
 * list, revoke, or rotate any key belonging to that same project —
 * including itself (self-revocation is allowed; see the `revoke` route
 * below). There is no administrative/role separation in this PR
 * (explicitly out of scope — ADR-011): a compromised key can mint
 * additional credentials for its own project. This is a deliberate,
 * documented property of the current self-hosted single-tier management
 * model, not an oversight.
 */

import {
  createApiKey,
  findApiKeyForProject,
  listApiKeysForProject,
  revokeApiKey,
  rotateApiKey,
  type ApiKeyRow,
  type RelayDb,
} from '@relay/db';
import type { Redis } from '@relay/redis';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import type { AuthRateLimitConfig } from '../auth.js';
import { hashApiKey } from '../auth.js';
import { errorEnvelope } from '../http-errors.js';
import { generateApiKey } from '../key-format.js';
import type { ManagementMetrics } from '../management-metrics.js';
import { decodeCursor, encodeCursor } from '../pagination.js';
import { requireAuth } from '../require-auth.js';

export interface ApiKeysRouteDependencies {
  db: RelayDb;
  redis: Redis;
  metrics: ManagementMetrics;
  authRateLimit: AuthRateLimitConfig;
}

const MAX_LIST_PAGE_SIZE = 100;
const DEFAULT_LIST_PAGE_SIZE = 20;

const createBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  expiresAt: z.string().datetime().optional(),
});

const listQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(MAX_LIST_PAGE_SIZE).default(DEFAULT_LIST_PAGE_SIZE),
  cursor: z.string().optional(),
});

interface ApiKeyParams {
  apiKeyId: string;
}

type KeyStatus = 'active' | 'revoked' | 'expired';

function deriveStatus(key: Pick<ApiKeyRow, 'revokedAt' | 'expiresAt'>, now: Date): KeyStatus {
  if (key.revokedAt != null) return 'revoked';
  if (key.expiresAt != null && key.expiresAt.getTime() <= now.getTime()) return 'expired';
  return 'active';
}

/** Metadata only — never `keyHash`, never a plaintext key. */
function serializeMetadata(key: ApiKeyRow, now: Date = new Date()) {
  return {
    id: key.id,
    name: key.name,
    keyPrefix: key.keyPrefix,
    createdAt: key.createdAt,
    expiresAt: key.expiresAt,
    revokedAt: key.revokedAt,
    lastUsedAt: key.lastUsedAt,
    rotatedTo: key.rotatedTo,
    status: deriveStatus(key, now),
  };
}

export function apiKeysPlugin(deps: ApiKeysRouteDependencies): FastifyPluginAsync {
  // eslint-disable-next-line @typescript-eslint/require-await
  return async function plugin(instance) {
    instance.post('/api/v1/api-keys', async (request, reply) => {
      const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
      if (!auth) return;

      const body = createBodySchema.safeParse(request.body);
      if (!body.success) {
        return reply
          .code(400)
          .send(errorEnvelope('VALIDATION_ERROR', 'invalid request body', request.id));
      }

      const now = new Date();
      const { rawKey, keyPrefix } = generateApiKey();

      const created = await createApiKey(deps.db, {
        projectId: auth.projectId,
        name: body.data.name,
        keyHash: hashApiKey(rawKey),
        keyPrefix,
        expiresAt: body.data.expiresAt ? new Date(body.data.expiresAt) : null,
        now,
      });

      deps.metrics.apiKeyCreatedTotal.inc();
      // Audit log: action/outcome/actor/subject — never the secret, the
      // hash, or the Authorization header (docs/06-SECURITY.md "Logging").
      request.log.info(
        {
          action: 'api_key.create',
          outcome: 'success',
          apiKeyId: created.id,
          projectId: auth.projectId,
          actorApiKeyId: auth.apiKeyId,
        },
        'API key created',
      );

      // The one and only time the plaintext key is ever returned —
      // docs/05-API.md "One-time secret display".
      return reply.code(201).send({
        id: created.id,
        name: created.name,
        key: rawKey,
        keyPrefix: created.keyPrefix,
        expiresAt: created.expiresAt,
        createdAt: created.createdAt,
      });
    });

    instance.get<{ Querystring: unknown }>('/api/v1/api-keys', async (request, reply) => {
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

      const keys = await listApiKeysForProject(deps.db, {
        projectId: auth.projectId,
        limit: query.data.limit,
        cursor,
      });

      const now = new Date();
      const last = keys[keys.length - 1];
      const nextCursor =
        keys.length === query.data.limit && last
          ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id })
          : null;

      return { keys: keys.map((k) => serializeMetadata(k, now)), nextCursor };
    });

    instance.post<{ Params: ApiKeyParams }>(
      '/api/v1/api-keys/:apiKeyId/revoke',
      async (request, reply) => {
        const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
        if (!auth) return;

        // Self-revocation is deliberately allowed — see module doc.
        // Revocation is idempotent: revoking an already-revoked key is
        // not an error, it just doesn't move revoked_at again.
        const now = new Date();
        const didRevoke = await revokeApiKey(deps.db, {
          apiKeyId: request.params.apiKeyId,
          projectId: auth.projectId,
          now,
        });

        const key = await findApiKeyForProject(deps.db, {
          apiKeyId: request.params.apiKeyId,
          projectId: auth.projectId,
        });
        if (!key) {
          return reply.code(404).send(errorEnvelope('NOT_FOUND', 'API key not found', request.id));
        }

        if (didRevoke) {
          deps.metrics.apiKeyRevokedTotal.inc();
          request.log.info(
            {
              action: 'api_key.revoke',
              outcome: 'success',
              apiKeyId: key.id,
              projectId: auth.projectId,
              actorApiKeyId: auth.apiKeyId,
              selfRevocation: key.id === auth.apiKeyId,
            },
            'API key revoked',
          );
        }

        return {
          id: key.id,
          status: deriveStatus(key, now),
          revokedAt: key.revokedAt,
        };
      },
    );

    instance.post<{ Params: ApiKeyParams }>(
      '/api/v1/api-keys/:apiKeyId/rotate',
      async (request, reply) => {
        const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
        if (!auth) return;

        const now = new Date();
        const existing = await findApiKeyForProject(deps.db, {
          apiKeyId: request.params.apiKeyId,
          projectId: auth.projectId,
        });
        if (!existing) {
          return reply.code(404).send(errorEnvelope('NOT_FOUND', 'API key not found', request.id));
        }

        const { rawKey, keyPrefix } = generateApiKey();
        const result = await rotateApiKey(deps.db, {
          oldApiKeyId: request.params.apiKeyId,
          projectId: auth.projectId,
          newKeyHash: hashApiKey(rawKey),
          newKeyPrefix: keyPrefix,
          newName: existing.name,
          newExpiresAt: existing.expiresAt,
          now,
        });

        if (result.outcome === 'not_found') {
          // Raced with a concurrent delete-equivalent (there is none
          // today, but defensive) or cross-project — same 404.
          return reply.code(404).send(errorEnvelope('NOT_FOUND', 'API key not found', request.id));
        }

        deps.metrics.apiKeyRotatedTotal.inc();
        request.log.info(
          {
            action: 'api_key.rotate',
            outcome: 'success',
            oldApiKeyId: existing.id,
            newApiKeyId: result.newKey.id,
            projectId: auth.projectId,
            actorApiKeyId: auth.apiKeyId,
          },
          'API key rotated',
        );

        // The old key is NOT auto-revoked — see schema.ts's `rotatedTo`
        // doc comment and ADR-011.
        return reply.code(201).send({
          oldApiKeyId: existing.id,
          oldKeyStatus: deriveStatus(existing, now),
          newKey: {
            id: result.newKey.id,
            name: result.newKey.name,
            key: rawKey,
            keyPrefix: result.newKey.keyPrefix,
            expiresAt: result.newKey.expiresAt,
            createdAt: result.newKey.createdAt,
          },
        });
      },
    );
  };
}
