/**
 * Webhook ingestion orchestration — the critical inbound path:
 *
 *   raw bytes -> validate source -> verify signature -> determine dedup key
 *     -> PostgreSQL transaction (event + deliveries) -> COMMIT -> respond
 *
 * This module coordinates `packages/verify` (signature check),
 * `packages/core` (initial delivery state, ULID generation), and
 * `packages/db` (persistence) — it does not implement any of those
 * concerns itself, per CLAUDE.md "Architecture boundaries": apps/api is
 * "application orchestration," not where business rules or SQL live.
 *
 * Redis is never consulted for the ingestion decision itself
 * (docs/02-ARCHITECTURE.md "Ingest path": "If Redis is unavailable after
 * commit, the provider still receives success because the durable work
 * exists in PostgreSQL") — this function returns `createdDeliveries`
 * purely so `route.ts` can best-effort publish `delivery.pending`
 * WebSocket notifications (ADR-012) AFTER this function has already
 * returned a successful, durably-committed result; it never blocks or
 * conditions the ingest outcome on Redis.
 */

import { createPendingDelivery, generateUlid } from '@relay/core';
import {
  findSourceById,
  ingestEvent,
  isSourceExpired,
  listActiveDestinationsForSource,
  type DeliveryInsertRow,
  type NewDeliveryInput,
  type RelayDb,
} from '@relay/db';
import { GENERIC_SIGNATURE_HEADER, getVerifierForProvider } from '@relay/verify';
import { randomBytes } from 'node:crypto';

import { decryptSecret } from '../secrets.js';
import { extractDedupKey } from './dedup-key.js';

export type IngestWebhookOutcome =
  | { kind: 'created'; eventId: string; projectId: string; createdDeliveries: DeliveryInsertRow[] }
  | { kind: 'duplicate'; eventId: string }
  | { kind: 'rejected'; reason: RejectionReason; message: string };

export type RejectionReason =
  'unknown_source' | 'expired_source' | 'invalid_signature' | 'unverifiable_provider';

export interface IngestWebhookInput {
  sourceId: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
  contentType: string | null;
  now: Date;
  encryptionKey: string;
}

export interface IngestWebhookDependencies {
  db: RelayDb;
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const raw = headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

export async function ingestWebhook(
  deps: IngestWebhookDependencies,
  input: IngestWebhookInput,
): Promise<IngestWebhookOutcome> {
  const { db } = deps;

  const source = await findSourceById(db, input.sourceId);
  if (!source) {
    // Same outcome as an expired source — see findSourceById's doc comment:
    // the source ID is itself a credential, so we don't distinguish
    // "never existed" from "existed but expired" to the caller.
    return { kind: 'rejected', reason: 'unknown_source', message: 'source not found' };
  }
  if (isSourceExpired(source, input.now)) {
    return { kind: 'rejected', reason: 'expired_source', message: 'source not found' };
  }

  let signatureValid: boolean | null = null;
  if (source.signingSecretCiphertext != null) {
    const verifier = getVerifierForProvider(source.provider);
    if (!verifier) {
      return {
        kind: 'rejected',
        reason: 'unverifiable_provider',
        message: 'source has a signing secret but no implemented verifier for its provider',
      };
    }

    const secret = decryptSecret(source.signingSecretCiphertext, input.encryptionKey);
    const result = verifier({
      rawBody: input.rawBody,
      signatureHeaderValue: headerValue(input.headers, GENERIC_SIGNATURE_HEADER),
      secret,
    });

    if (!result.valid) {
      return { kind: 'rejected', reason: 'invalid_signature', message: 'invalid signature' };
    }
    signatureValid = true;
  }

  const dedupKey = extractDedupKey(input.headers);

  const destinations = await listActiveDestinationsForSource(db, {
    projectId: source.projectId,
    sourceId: source.id,
  });

  const eventId = generateUlid(input.now, () => randomBytes(16));

  const deliveryInputs: NewDeliveryInput[] = destinations.map((destination) => {
    const initial = createPendingDelivery({ now: input.now });
    return {
      destinationId: destination.id,
      // createPendingDelivery always returns 'pending' — the literal is
      // asserted here since NewDeliveryInput narrows status to 'pending'
      // (fresh deliveries never start in any other state).
      status: 'pending' as const,
      attemptCount: initial.attemptCount,
      nextAttemptAt: initial.nextAttemptAt,
      leaseExpiresAt: initial.leaseExpiresAt,
      leaseOwner: initial.leaseOwner,
      completedAt: initial.completedAt,
    };
  });

  const result = await ingestEvent(db, {
    event: {
      id: eventId,
      projectId: source.projectId,
      sourceId: source.id,
      receivedAt: input.now,
      method: input.method,
      headers: input.headers,
      body: input.rawBody,
      bodySize: input.rawBody.byteLength,
      contentType: input.contentType,
      signatureValid,
      dedupKey,
      parsed: null,
    },
    deliveries: deliveryInputs,
  });

  return result.duplicate
    ? { kind: 'duplicate', eventId: result.event.id }
    : {
        kind: 'created',
        eventId: result.event.id,
        projectId: source.projectId,
        createdDeliveries: result.createdDeliveries,
      };
}
