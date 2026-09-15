/**
 * Outbound HTTP transport — pure I/O, no business/state-machine rules
 * (those stay in `@relay/core` and are applied by `delivery-executor.ts`).
 * This module's only job: send one bounded-timeout HTTP request and
 * capture a bounded-size response, or report why it couldn't.
 *
 * Uses Node's built-in `fetch` (undici) rather than adding an HTTP client
 * dependency — see CLAUDE.md "Implementation discipline": the existing
 * stack (global `fetch` + `AbortController`, available without DOM lib on
 * Node 22's `@types/node`) already covers everything this needs.
 *
 * ## Timeouts
 *
 * docs/04-DELIVERY-ENGINE.md doesn't specify distinct timeout phases,
 * only that execution must be bounded. Node's `fetch` doesn't expose a
 * raw-socket connect callback (that would require swapping the HTTP
 * client, out of scope here), so the closest honest two-phase split
 * achievable with `fetch` + `AbortController` is used:
 *
 * - `responseTimeoutMs` bounds DNS + connect + TLS + request send + time
 *   to the first byte of the response (i.e. until `fetch()` resolves).
 * - `totalTimeoutMs` bounds the entire execution including reading the
 *   (bounded) response body — a single overall ceiling, satisfying "do
 *   not leave sockets/request handles hanging after timeout."
 *
 * Both timers share one `AbortController`; each fires with a distinct
 * `DOMException` reason so the caller can tell which phase timed out.
 *
 * ## Redirects
 *
 * `redirect: 'manual'` — Relay does not follow redirects (docs/06-SECURITY.md
 * "Redirects: disable by default initially"). Node's `fetch` (unlike a
 * browser) returns the actual 3xx status and headers for a manual
 * redirect rather than an opaque response, so the 3xx is classified like
 * any other response by `@relay/core`'s `classifyDeliveryResult` — a
 * terminal (non-retryable) outcome, since Relay never treats a redirect
 * as something to follow or retry.
 */

/** Response headers that are never captured — see `captureResponseHeaders`. */
const OMITTED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  // May carry destination-side session data never intended for Relay to
  // persist; also unbounded in practice (multiple Set-Cookie values).
  'set-cookie',
]);

/** Bound on total captured response header bytes — headers are for
 * debugging an attempt, not arbitrary blob storage (docs/03-DATA-MODEL.md
 * "Attempts should be designed for time partitioning" implies bounded row
 * size, not just the body). */
const MAX_RESPONSE_HEADERS_BYTES = 8192;

export interface SendHttpRequestInput {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Buffer;
  responseTimeoutMs: number;
  totalTimeoutMs: number;
  /** Hard cap on captured response body bytes. Callers must keep this
   * `<=` the `attempts.response_body` CHECK constraint's bound
   * (`packages/db/src/schema.ts`, currently 64 KiB) or the eventual
   * INSERT will fail. */
  maxResponseBodyBytes: number;
}

export type HttpExecutionResult =
  | {
      kind: 'response';
      statusCode: number;
      headers: Record<string, string>;
      body: Buffer;
      bodyTruncated: boolean;
      durationMs: number;
    }
  | { kind: 'timeout'; phase: 'response' | 'total'; durationMs: number; message: string }
  | { kind: 'network_error'; durationMs: number; message: string };

function captureResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  let bytes = 0;

  for (const [name, value] of headers.entries()) {
    if (OMITTED_RESPONSE_HEADERS.has(name)) continue;

    const entryBytes = name.length + value.length;
    if (bytes + entryBytes > MAX_RESPONSE_HEADERS_BYTES) continue;

    out[name] = value;
    bytes += entryBytes;
  }

  return out;
}

/**
 * Reads `response.body` up to `maxBytes`, cancelling the underlying
 * stream (releasing the connection) as soon as the bound is hit rather
 * than reading-then-discarding — never buffers more than `maxBytes` in
 * memory regardless of how large the destination's actual response is.
 */
async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<{ body: Buffer; truncated: boolean }> {
  if (response.body === null) {
    return { body: Buffer.alloc(0), truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const result: { done: boolean; value?: Uint8Array } = await reader.read();
      if (result.done || !result.value) break;

      const chunk = Buffer.from(result.value);
      if (total + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - total));
        total = maxBytes;
        truncated = true;
        await reader.cancel('response body exceeds configured maximum').catch(() => undefined);
        break;
      }

      chunks.push(chunk);
      total += chunk.length;
    }
  } finally {
    reader.releaseLock();
  }

  return { body: Buffer.concat(chunks), truncated };
}

function isTimeoutReason(reason: unknown, marker: string): boolean {
  return reason instanceof Error && reason.name === 'TimeoutError' && reason.message === marker;
}

export async function sendHttpRequest(input: SendHttpRequestInput): Promise<HttpExecutionResult> {
  const startedAt = Date.now();
  const controller = new AbortController();

  const RESPONSE_PHASE_MARKER = 'relay:response-phase-timeout';
  const TOTAL_PHASE_MARKER = 'relay:total-phase-timeout';

  const responseTimer = setTimeout(() => {
    controller.abort(new DOMException(RESPONSE_PHASE_MARKER, 'TimeoutError'));
  }, input.responseTimeoutMs);
  const totalTimer = setTimeout(() => {
    controller.abort(new DOMException(TOTAL_PHASE_MARKER, 'TimeoutError'));
  }, input.totalTimeoutMs);

  try {
    let response: Response;
    try {
      response = await fetch(input.url, {
        method: input.method,
        headers: input.headers,
        body: input.body,
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      const durationMs = Date.now() - startedAt;

      if (isTimeoutReason(controller.signal.reason, RESPONSE_PHASE_MARKER)) {
        return {
          kind: 'timeout',
          phase: 'response',
          durationMs,
          message: `response not received within ${String(input.responseTimeoutMs)}ms`,
        };
      }
      if (isTimeoutReason(controller.signal.reason, TOTAL_PHASE_MARKER)) {
        return {
          kind: 'timeout',
          phase: 'total',
          durationMs,
          message: `execution exceeded overall timeout of ${String(input.totalTimeoutMs)}ms`,
        };
      }

      return { kind: 'network_error', durationMs, message: describeNetworkError(error) };
    }

    clearTimeout(responseTimer);

    try {
      const { body, truncated } = await readBoundedBody(response, input.maxResponseBodyBytes);
      return {
        kind: 'response',
        statusCode: response.status,
        headers: captureResponseHeaders(response.headers),
        body,
        bodyTruncated: truncated,
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      if (isTimeoutReason(controller.signal.reason, TOTAL_PHASE_MARKER)) {
        return {
          kind: 'timeout',
          phase: 'total',
          durationMs,
          message: `execution exceeded overall timeout of ${String(input.totalTimeoutMs)}ms`,
        };
      }
      return { kind: 'network_error', durationMs, message: describeNetworkError(error) };
    }
  } finally {
    clearTimeout(responseTimer);
    clearTimeout(totalTimer);
  }
}

/** Normalizes a thrown fetch error into a short, loggable/persistable
 * description — never the full stack (bounded `attempts.error` column,
 * and stack traces can leak local paths/internals). */
function describeNetworkError(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause;
    if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string') {
      return `${cause.code}: ${cause.message}`;
    }
    return error.message;
  }
  return 'unknown network error';
}
