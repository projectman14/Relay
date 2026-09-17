/**
 * `POST /in/:sourceId` — docs/05-API.md "Ingestion". Registered as a
 * Fastify plugin in its own encapsulated context so the raw-body
 * content-type parser (required for signature verification and raw-byte
 * persistence — ADR-006) applies only to this route, not the rest of the
 * app.
 *
 * Exposed as a plugin factory (`ingestionPlugin(deps)` returns a function
 * for `app.register(...)`) rather than a function taking `app` as a typed
 * parameter directly: Fastify resolves the plugin's instance type
 * contextually through `register`'s own overloads, which sidesteps a
 * structural mismatch between the app's narrowed Pino logger type (see
 * `app.ts`'s comment on `buildApp`'s inferred return type) and Fastify's
 * default `FastifyInstance` generic that occurs when a plugin function is
 * typed standalone.
 */

import { createDeliveryEvent } from '@relay/core';
import type { DeliveryInsertRow, RelayDb } from '@relay/db';
import type { Redis } from '@relay/redis';
import type { FastifyPluginAsync } from 'fastify';

import { errorEnvelope } from '../http-errors.js';
import type { IngestMetrics } from '../metrics.js';
import type { WebSocketMetrics } from '../ws/metrics.js';
import {
  publishDeliveryEventBestEffort,
  type PublishWarnLogger,
} from '../ws/publish-delivery-event.js';
import { ingestWebhook, type RejectionReason } from './ingest-webhook.js';
import { scheduleCreatedDeliveriesBestEffort } from './schedule-created-deliveries.js';

export interface IngestionRouteDependencies {
  db: RelayDb;
  encryptionKey: string;
  maxBodyBytes: number;
  metrics: IngestMetrics;
  redis: Redis;
  wsMetrics: WebSocketMetrics;
}

function statusForRejection(reason: RejectionReason): number {
  switch (reason) {
    case 'unknown_source':
    case 'expired_source':
      return 404;
    case 'invalid_signature':
      return 401;
    case 'unverifiable_provider':
      return 500;
  }
}

/** Fire-and-forget immediate Redis scheduling of every delivery just
 * created by this ingest — see the call site's comment for why this is
 * never awaited into the response path. A freshly created pending
 * delivery always has a `nextAttemptAt` (`packages/core`'s
 * `createPendingDelivery` sets it to the ingest time) — the filter below
 * is defensive, not expected to ever drop an entry. */
function scheduleIngestDeliveries(
  deps: IngestionRouteDependencies,
  createdDeliveries: DeliveryInsertRow[],
  logger: PublishWarnLogger,
): void {
  const entries = createdDeliveries
    .filter((delivery): delivery is DeliveryInsertRow & { nextAttemptAt: Date } =>
      Boolean(delivery.nextAttemptAt),
    )
    .map((delivery) => ({ deliveryId: delivery.id, nextAttemptAt: delivery.nextAttemptAt }));

  void scheduleCreatedDeliveriesBestEffort(deps.redis, entries, deps.metrics, logger);
}

/** Fire-and-forget publish of one `delivery.pending` event per delivery
 * just created by this ingest — see the call site's comment for why this
 * is never awaited into the response path. */
function publishIngestDeliveryEvents(
  deps: IngestionRouteDependencies,
  projectId: string,
  sourceId: string,
  createdDeliveries: DeliveryInsertRow[],
  logger: PublishWarnLogger,
): void {
  const now = new Date();
  for (const delivery of createdDeliveries) {
    void publishDeliveryEventBestEffort(
      deps.redis,
      {
        projectId,
        event: createDeliveryEvent(
          'delivery.pending',
          {
            id: delivery.id,
            eventId: delivery.eventId,
            sourceId,
            destinationId: delivery.destinationId,
            status: 'pending',
            attemptCount: delivery.attemptCount,
          },
          now,
        ),
      },
      deps.wsMetrics,
      logger,
    );
  }
}

interface IngestParams {
  sourceId: string;
}

export function ingestionPlugin(deps: IngestionRouteDependencies): FastifyPluginAsync {
  // async with no top-level await: required by the FastifyPluginAsync
  // contract (registration itself is synchronous; the route handler below
  // is async separately).
  // eslint-disable-next-line @typescript-eslint/require-await
  return async function plugin(instance) {
    const rawBufferParser: Parameters<typeof instance.addContentTypeParser>[2] = (
      _request,
      body,
      done,
    ) => {
      done(null, body);
    };

    // Fastify registers default parsers for 'application/json' and
    // 'text/plain' at the root app instance. Those are exact-match and
    // take precedence over a child-scoped '*' wildcard, so a webhook sent
    // with either of those content types would otherwise still get
    // JSON/string-parsed by the inherited root parser despite this
    // encapsulated override. Explicitly re-registering both here (in
    // addition to '*' for everything else) ensures every content type is
    // captured as a raw Buffer within this route's scope.
    instance.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: deps.maxBodyBytes },
      rawBufferParser,
    );
    instance.addContentTypeParser(
      'text/plain',
      { parseAs: 'buffer', bodyLimit: deps.maxBodyBytes },
      rawBufferParser,
    );
    instance.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: deps.maxBodyBytes },
      rawBufferParser,
    );

    instance.post<{ Params: IngestParams }>(
      '/in/:sourceId',
      { bodyLimit: deps.maxBodyBytes },
      async (request, reply) => {
        const startedAt = process.hrtime.bigint();
        const rawBody = request.body as Buffer;
        const payloadBytes = rawBody.byteLength;
        deps.metrics.payloadBytes.observe(payloadBytes);

        const headers = request.headers as Record<string, string | string[] | undefined>;
        const contentType = headers['content-type'] ?? null;

        let outcome;
        try {
          outcome = await ingestWebhook(
            { db: deps.db },
            {
              sourceId: request.params.sourceId,
              method: request.method,
              headers,
              rawBody,
              contentType: Array.isArray(contentType) ? (contentType[0] ?? null) : contentType,
              now: new Date(),
              encryptionKey: deps.encryptionKey,
            },
          );
        } catch (error) {
          const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
          deps.metrics.requestsTotal.labels('rejected').inc();
          deps.metrics.errorsTotal.labels('database_error').inc();
          deps.metrics.durationSeconds.labels('rejected').observe(durationSeconds);
          request.log.error(
            { err: error, sourceId: request.params.sourceId, durationMs: durationSeconds * 1000 },
            'ingestion failed',
          );
          return reply
            .code(500)
            .send(errorEnvelope('INTERNAL_ERROR', 'internal server error', request.id));
        }

        const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;

        if (outcome.kind === 'rejected') {
          deps.metrics.requestsTotal.labels('rejected').inc();
          deps.metrics.errorsTotal.labels(outcome.reason).inc();
          deps.metrics.durationSeconds.labels('rejected').observe(durationSeconds);
          request.log.warn(
            {
              sourceId: request.params.sourceId,
              reason: outcome.reason,
              durationMs: durationSeconds * 1000,
              payloadBytes,
            },
            'webhook rejected',
          );
          return reply
            .code(statusForRejection(outcome.reason))
            .send(errorEnvelope(outcome.reason.toUpperCase(), 'webhook rejected', request.id));
        }

        deps.metrics.requestsTotal.labels(outcome.kind).inc();
        deps.metrics.durationSeconds.labels(outcome.kind).observe(durationSeconds);
        request.log.info(
          {
            sourceId: request.params.sourceId,
            eventId: outcome.eventId,
            result: outcome.kind,
            durationMs: durationSeconds * 1000,
            payloadBytes,
          },
          'webhook ingested',
        );

        // Fire-and-forget, deliberately never awaited: the ingest
        // response's latency/success must never depend on Redis
        // (docs/02-ARCHITECTURE.md "Ingest path") — both calls below run
        // AFTER the durable commit `outcome` above already proves
        // happened. Scheduling puts the delivery in front of the
        // worker's claim loop immediately instead of waiting for the
        // next reconciliation tick; publishing is a best-effort live
        // notification (ADR-012). Two independent, unrelated concerns —
        // a failure in one never affects the other. A duplicate has no
        // new deliveries to schedule or announce.
        if (outcome.kind === 'created') {
          scheduleIngestDeliveries(deps, outcome.createdDeliveries, request.log);
          publishIngestDeliveryEvents(
            deps,
            outcome.projectId,
            request.params.sourceId,
            outcome.createdDeliveries,
            request.log,
          );
        }

        return reply
          .code(outcome.kind === 'created' ? 201 : 200)
          .send({ id: outcome.eventId, duplicate: outcome.kind === 'duplicate' });
      },
    );
  };
}
