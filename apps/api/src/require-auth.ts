/**
 * Fastify-facing authentication wrapper — the single place every
 * protected route calls into, so the 401/429 response shaping,
 * rate-limit `Retry-After` header, and authentication metrics are
 * applied consistently everywhere rather than copy-pasted per route
 * (ADR-011).
 */

import type { RelayDb } from '@relay/db';
import type { Redis } from '@relay/redis';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { authenticateApiKey, type AuthenticatedContext, type AuthRateLimitConfig } from './auth.js';
import { errorEnvelope } from './http-errors.js';
import type { ManagementMetrics } from './management-metrics.js';

export interface RequireAuthDependencies {
  db: RelayDb;
  redis: Redis;
  metrics: ManagementMetrics;
}

export async function requireAuth(
  deps: RequireAuthDependencies,
  rateLimit: AuthRateLimitConfig,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<AuthenticatedContext | null> {
  const result = await authenticateApiKey(
    { db: deps.db, redis: deps.redis },
    { authorizationHeader: request.headers.authorization, clientIp: request.ip },
    rateLimit,
    request.log,
  );

  if (result.outcome === 'authenticated') {
    return { projectId: result.projectId, apiKeyId: result.apiKeyId };
  }

  if (result.outcome === 'rate_limited') {
    deps.metrics.authenticationRateLimitedTotal.inc();
    await reply
      .code(429)
      .header('retry-after', Math.max(1, Math.ceil(result.retryAfterMs / 1000)))
      .send(errorEnvelope('RATE_LIMITED', 'too many authentication attempts', request.id));
    return null;
  }

  deps.metrics.authenticationFailuresTotal.labels('missing_or_invalid_credential').inc();
  await reply
    .code(401)
    .send(errorEnvelope('UNAUTHENTICATED', 'missing or invalid API credential', request.id));
  return null;
}
