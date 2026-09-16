/**
 * Local forwarding — the CLI's entire "delivery" mechanism, and
 * deliberately a thin, dumb one (README "Forwarding contract"). Relay's
 * own delivery engine (durable retries, destination isolation, circuit
 * breakers — docs/04-DELIVERY-ENGINE.md) already ran before this code
 * ever sees an event; this module's only job is a single best-effort
 * HTTP POST of the exact original bytes to the developer's local
 * process. It is not, and must never become, a second delivery system:
 * no retries, no backoff, no state written back to Relay.
 *
 * ## What gets forwarded
 * - the original method, exactly as Relay recorded it;
 * - the original `Content-Type`, read from the payload response (the
 *   most authoritative source — it's what the raw bytes actually are);
 * - the original raw body bytes, untouched — never parsed and
 *   re-serialized (this matters for webhook signature verification on
 *   the receiving end, which is often computed over exact bytes);
 * - "safe" original headers: everything except a fixed strip-list (see
 *   `UNSAFE_HEADER_NAMES` — credential-bearing headers Relay's own
 *   inspection API already redacts to `[REDACTED]`, which must never be
 *   forwarded as a literal value, plus hop-by-hop/framing headers that
 *   are meaningless or wrong to replay verbatim to a different
 *   destination and port).
 * - `X-Relay-Event-Id` / `X-Relay-Delivery-Id` / `X-Relay-Source-Id` —
 *   added only if the original webhook didn't already define that exact
 *   header name (case-insensitively), so a customer header is never
 *   silently clobbered.
 *
 * ## Redirects
 * `redirect: 'manual'` — a 3xx from the local server is never followed;
 * it is reported as a forwarding failure like any other non-2xx.
 */

import type { Logger } from 'pino';

/** Headers Relay's own inspection API already redacts to the literal
 * string `[REDACTED]` (see `apps/api/src/redact.ts`) — must never be
 * forwarded as-is, since that string is not the real value and forwarding
 * it would be actively misleading, plus hop-by-hop/framing headers that
 * make no sense to replay verbatim to a different host/port. */
const UNSAFE_HEADER_NAMES = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'x-api-key',
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'keep-alive',
  'te',
  'trailer',
  'expect',
  // Content-Type is set explicitly and authoritatively from the payload
  // response below, never copied from the headers list, to avoid two
  // conflicting values.
  'content-type',
]);

export interface ForwardWebhookInput {
  forwardTo: URL;
  method: string;
  contentType: string | null;
  headers: Record<string, unknown>;
  body: Buffer;
  eventId: string;
  deliveryId: string;
  sourceId: string;
  timeoutMs?: number;
  /** An external signal (e.g. process-shutdown) that aborts this
   * forward in addition to its own internal timeout — see `commands/
   * listen.ts`'s shutdown handling ("clean close... HTTP forwarding
   * requests"). */
  signal?: AbortSignal;
}

export type ForwardOutcome =
  | { kind: 'success'; status: number; durationMs: number }
  | { kind: 'client_error'; status: number; durationMs: number }
  | { kind: 'server_error'; status: number; durationMs: number }
  | { kind: 'redirect_not_followed'; durationMs: number }
  | { kind: 'timeout'; durationMs: number }
  | { kind: 'network_error'; error: Error; durationMs: number };

function buildForwardHeaders(
  original: Record<string, unknown>,
  contentType: string | null,
  relayHeaders: { eventId: string; deliveryId: string; sourceId: string },
): Headers {
  const headers = new Headers();

  for (const [name, value] of Object.entries(original)) {
    const lower = name.toLowerCase();
    if (UNSAFE_HEADER_NAMES.has(lower)) continue;
    if (typeof value !== 'string') continue; // multi-value/odd shapes: skip rather than guess
    headers.set(name, value);
  }

  if (contentType) headers.set('content-type', contentType);

  const relayHeaderValues: Record<string, string> = {
    'x-relay-event-id': relayHeaders.eventId,
    'x-relay-delivery-id': relayHeaders.deliveryId,
    'x-relay-source-id': relayHeaders.sourceId,
  };
  for (const [name, value] of Object.entries(relayHeaderValues)) {
    // Never overwrite an equivalent header the original webhook already
    // defined — `Headers.has` is already case-insensitive per the Fetch
    // spec, so this correctly catches e.g. an original `X-Relay-Event-Id`.
    if (!headers.has(name)) headers.set(name, value);
  }

  return headers;
}

const DEFAULT_TIMEOUT_MS = 10_000;

export async function forwardWebhook(input: ForwardWebhookInput): Promise<ForwardOutcome> {
  const headers = buildForwardHeaders(input.headers, input.contentType, {
    eventId: input.eventId,
    deliveryId: input.deliveryId,
    sourceId: input.sourceId,
  });

  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = (): void => controller.abort();
  input.signal?.addEventListener('abort', onExternalAbort);
  const startedAt = Date.now();

  try {
    const response = await fetch(input.forwardTo, {
      method: input.method,
      headers,
      body: input.body,
      redirect: 'manual',
      signal: controller.signal,
    });
    const durationMs = Date.now() - startedAt;

    // Node's `fetch` (undici), with `redirect: 'manual'`, returns the
    // actual 3xx status rather than the browser-spec `opaqueredirect`
    // type — check the status range directly rather than `response.type`.
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      return { kind: 'redirect_not_followed', durationMs };
    }
    if (response.status >= 200 && response.status < 300) {
      return { kind: 'success', status: response.status, durationMs };
    }
    if (response.status >= 500) {
      return { kind: 'server_error', status: response.status, durationMs };
    }
    return { kind: 'client_error', status: response.status, durationMs };
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    if (error instanceof Error && error.name === 'AbortError') {
      return { kind: 'timeout', durationMs };
    }
    return { kind: 'network_error', error: error as Error, durationMs };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export function logForwardOutcome(
  logger: Logger,
  outcome: ForwardOutcome,
  context: { eventId: string; deliveryId: string; sourceId: string },
): void {
  switch (outcome.kind) {
    case 'success':
      logger.info(
        { ...context, status: outcome.status, durationMs: outcome.durationMs },
        'Forwarding event succeeded',
      );
      return;
    case 'client_error':
    case 'server_error':
      logger.warn(
        { ...context, status: outcome.status, durationMs: outcome.durationMs },
        'Forward failed: local server returned an error status',
      );
      return;
    case 'redirect_not_followed':
      logger.warn(
        { ...context, durationMs: outcome.durationMs },
        'Forward failed: local server returned a redirect, which is never followed',
      );
      return;
    case 'timeout':
      logger.warn(
        { ...context, durationMs: outcome.durationMs },
        'Forward failed: local server did not respond in time',
      );
      return;
    case 'network_error':
      logger.warn(
        { ...context, err: outcome.error, durationMs: outcome.durationMs },
        'Forward failed: network error reaching local server',
      );
      return;
  }
}
