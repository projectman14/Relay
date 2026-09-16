/**
 * Delivery inspection, payload retrieval, and replay — docs/05-API.md
 * "Deliveries", "Replay". Registered as its own encapsulated Fastify
 * plugin (same pattern as `ingestion/route.ts`).
 *
 * Every route here requires an authenticated API key
 * (`requireAuth`/`authenticateApiKey`) and every query is project-scoped
 * through it —
 * see `@relay/db`'s `findDeliveryForProject`/`listDlqEntries`/etc., which
 * make "belongs to another project" and "doesn't exist" the same
 * (`null`) result, so this layer never has to remember to check
 * ownership separately; it just turns `null` into 404.
 */

import { createDeliveryEvent } from '@relay/core';
import {
  findDeliveryForProject,
  getDeliveryEventPayload,
  listAttemptsForDelivery,
  replayDelivery,
  type RelayDb,
} from '@relay/db';
import { scheduleDelivery, type Redis } from '@relay/redis';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import type { AuthRateLimitConfig } from '../auth.js';
import { errorEnvelope } from '../http-errors.js';
import type { ManagementMetrics } from '../management-metrics.js';
import { decodeCursor, encodeCursor } from '../pagination.js';
import { redactSensitiveHeaders } from '../redact.js';
import { requireAuth } from '../require-auth.js';
import type { WebSocketMetrics } from '../ws/metrics.js';
import { publishDeliveryEventBestEffort } from '../ws/publish-delivery-event.js';

export interface DeliveriesRouteDependencies {
  db: RelayDb;
  redis: Redis;
  metrics: ManagementMetrics;
  authRateLimit: AuthRateLimitConfig;
  wsMetrics: WebSocketMetrics;
}

const MAX_ATTEMPTS_PAGE_SIZE = 100;
const DEFAULT_ATTEMPTS_PAGE_SIZE = 20;

const attemptsQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .positive()
    .max(MAX_ATTEMPTS_PAGE_SIZE)
    .default(DEFAULT_ATTEMPTS_PAGE_SIZE),
  cursor: z.string().optional(),
});

interface DeliveryParams {
  deliveryId: string;
}

function serializeAttempt(attempt: {
  id: string;
  attemptNumber: number;
  startedAt: Date;
  durationMs: number | null;
  statusCode: number | null;
  responseHeaders: unknown;
  responseBody: Buffer | null;
  responseBodyTruncated: boolean;
  error: string | null;
}) {
  return {
    id: attempt.id,
    attemptNumber: attempt.attemptNumber,
    startedAt: attempt.startedAt,
    durationMs: attempt.durationMs,
    statusCode: attempt.statusCode,
    responseHeaders: redactSensitiveHeaders(attempt.responseHeaders),
    responseBody: attempt.responseBody ? attempt.responseBody.toString('base64') : null,
    responseBodyTruncated: attempt.responseBodyTruncated,
    error: attempt.error,
  };
}

export function deliveriesPlugin(deps: DeliveriesRouteDependencies): FastifyPluginAsync {
  // eslint-disable-next-line @typescript-eslint/require-await
  return async function plugin(instance) {
    instance.get<{ Params: DeliveryParams }>(
      '/api/v1/deliveries/:deliveryId',
      async (request, reply) => {
        const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
        if (!auth) return;

        const detail = await findDeliveryForProject(deps.db, {
          deliveryId: request.params.deliveryId,
          projectId: auth.projectId,
        });
        if (!detail) {
          return reply.code(404).send(errorEnvelope('NOT_FOUND', 'delivery not found', request.id));
        }

        return {
          delivery: {
            id: detail.delivery.id,
            eventId: detail.delivery.eventId,
            destinationId: detail.delivery.destinationId,
            status: detail.delivery.status,
            attemptCount: detail.delivery.attemptCount,
            nextAttemptAt: detail.delivery.nextAttemptAt,
            leaseOwner: detail.delivery.leaseOwner,
            leaseExpiresAt: detail.delivery.leaseExpiresAt,
            createdAt: detail.delivery.createdAt,
            completedAt: detail.delivery.completedAt,
            replayedFrom: detail.delivery.replayedFrom,
          },
          event: {
            id: detail.event.id,
            receivedAt: detail.event.receivedAt,
            method: detail.event.method,
            contentType: detail.event.contentType,
            bodySize: detail.event.bodySize,
            signatureValid: detail.event.signatureValid,
            headers: redactSensitiveHeaders(detail.event.headers),
          },
          destination: {
            id: detail.destination.id,
            name: detail.destination.name,
            type: detail.destination.type,
            url: detail.destination.url,
            maxConcurrency: detail.destination.maxConcurrency,
            rateLimitRps: detail.destination.rateLimitRps,
            circuitState: detail.destination.circuitState,
            disabledAt: detail.destination.disabledAt,
            // signingSecretCiphertext is intentionally never returned.
          },
        };
      },
    );

    instance.get<{ Params: DeliveryParams; Querystring: unknown }>(
      '/api/v1/deliveries/:deliveryId/attempts',
      async (request, reply) => {
        const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
        if (!auth) return;

        const query = attemptsQuerySchema.safeParse(request.query);
        if (!query.success) {
          return reply
            .code(400)
            .send(errorEnvelope('VALIDATION_ERROR', 'invalid query parameters', request.id));
        }

        const detail = await findDeliveryForProject(deps.db, {
          deliveryId: request.params.deliveryId,
          projectId: auth.projectId,
        });
        if (!detail) {
          return reply.code(404).send(errorEnvelope('NOT_FOUND', 'delivery not found', request.id));
        }

        const cursor = decodeCursor<number>(query.data.cursor);
        const attempts = await listAttemptsForDelivery(deps.db, {
          deliveryId: request.params.deliveryId,
          limit: query.data.limit,
          cursor,
        });

        const nextCursor =
          attempts.length === query.data.limit
            ? encodeCursor(attempts[attempts.length - 1]!.attemptNumber)
            : null;

        return { attempts: attempts.map(serializeAttempt), nextCursor };
      },
    );

    instance.get<{ Params: DeliveryParams }>(
      '/api/v1/deliveries/:deliveryId/payload',
      async (request, reply) => {
        const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
        if (!auth) return;

        const payload = await getDeliveryEventPayload(deps.db, {
          deliveryId: request.params.deliveryId,
          projectId: auth.projectId,
        });
        if (!payload) {
          return reply.code(404).send(errorEnvelope('NOT_FOUND', 'delivery not found', request.id));
        }

        reply.type(payload.contentType ?? 'application/octet-stream');
        return reply.send(payload.body);
      },
    );

    instance.post<{ Params: DeliveryParams }>(
      '/api/v1/deliveries/:deliveryId/replay',
      async (request, reply) => {
        const auth = await requireAuth(deps, deps.authRateLimit, request, reply);
        if (!auth) return;

        const idempotencyKey = request.headers['idempotency-key'];
        if (!idempotencyKey || Array.isArray(idempotencyKey)) {
          return reply
            .code(400)
            .send(
              errorEnvelope(
                'IDEMPOTENCY_KEY_REQUIRED',
                'the Idempotency-Key header is required for replay',
                request.id,
              ),
            );
        }

        let result;
        try {
          result = await replayDelivery(deps.db, {
            originalDeliveryId: request.params.deliveryId,
            projectId: auth.projectId,
            idempotencyKey,
            now: new Date(),
          });
        } catch (error) {
          deps.metrics.deliveryReplayFailuresTotal.labels('internal_error').inc();
          request.log.error({ err: error, deliveryId: request.params.deliveryId }, 'replay failed');
          return reply.code(500).send(errorEnvelope('INTERNAL_ERROR', 'replay failed', request.id));
        }

        if (result.outcome === 'not_found') {
          return reply.code(404).send(errorEnvelope('NOT_FOUND', 'delivery not found', request.id));
        }
        if (result.outcome === 'not_eligible') {
          return reply
            .code(409)
            .send(
              errorEnvelope(
                'REPLAY_NOT_ELIGIBLE',
                `delivery in status "${result.currentStatus}" cannot be replayed`,
                request.id,
              ),
            );
        }

        deps.metrics.deliveryReplaysTotal
          .labels(result.idempotent ? 'idempotent' : 'created')
          .inc();
        request.log.info(
          {
            originalDeliveryId: request.params.deliveryId,
            replayDeliveryId: result.delivery.id,
            idempotent: result.idempotent,
          },
          result.idempotent ? 'replay idempotent hit' : 'replay created',
        );

        // A genuinely idempotent repeat created nothing new — nothing to
        // announce (docs/04-DELIVERY-ENGINE.md "Replay" "Idempotency").
        // The new delivery's subsequent lifecycle (claimed, succeeded,
        // etc.) publishes its own normal events from the worker — replay
        // is never a special execution path (ADR-012).
        if (!result.idempotent) {
          await publishDeliveryEventBestEffort(
            deps.redis,
            {
              projectId: auth.projectId,
              event: createDeliveryEvent(
                'delivery.replayed',
                {
                  id: result.delivery.id,
                  eventId: result.delivery.eventId,
                  sourceId: result.sourceId,
                  destinationId: result.delivery.destinationId,
                  status: 'pending',
                  attemptCount: result.delivery.attemptCount,
                  replayedFrom: request.params.deliveryId,
                },
                new Date(),
              ),
            },
            deps.wsMetrics,
            request.log,
          );
        }

        // Best-effort — see docs/04-DELIVERY-ENGINE.md "Redis scheduling
        // is best-effort": PostgreSQL already holds the authoritative,
        // correct next_attempt_at; reconciliation recovers a missing
        // Redis entry. Never fail the request over this.
        if (result.delivery.nextAttemptAt) {
          try {
            await scheduleDelivery(deps.redis, result.delivery.id, result.delivery.nextAttemptAt);
          } catch (error) {
            deps.metrics.deliveryReplayFailuresTotal.labels('redis_schedule_failed').inc();
            request.log.warn(
              { err: error, replayDeliveryId: result.delivery.id },
              'failed to schedule replay into Redis — reconciliation will recover it',
            );
          }
        }

        return reply.code(result.idempotent ? 200 : 201).send({
          originalDeliveryId: request.params.deliveryId,
          replayDeliveryId: result.delivery.id,
          status: result.delivery.status,
          idempotent: result.idempotent,
        });
      },
    );
  };
}
