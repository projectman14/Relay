/**
 * Browser-compatible authentication fallback (ADR-012, docs/06-SECURITY.md
 * "Authentication"): a native browser `WebSocket` cannot set an
 * `Authorization` header, and this project deliberately never accepts a
 * credential via a query parameter (URLs land in access logs, proxy logs,
 * and browser history — see the ADR's "Authentication" section for the
 * full reasoning). Instead, a connection that arrives without an
 * `Authorization` header is upgraded, then given a bounded window to send
 * exactly one JSON control message:
 *
 *   { "type": "auth", "token": "relay_<prefix>_<secret>" }
 *
 * before being authenticated exactly like any other request — see
 * `route.ts`, which passes the resulting token through the existing
 * `authenticateApiKey` (never a separate/duplicated credential check).
 *
 * The raw token is present in one WebSocket frame, briefly, in server
 * memory — never in a URL, never in an access log line, never echoed
 * back to the client.
 */

import type { WebSocket } from 'ws';

export interface FirstAuthMessage {
  token: string;
}

function parseAuthMessage(raw: string): FirstAuthMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const candidate = parsed as Record<string, unknown>;
  if (candidate.type !== 'auth' || typeof candidate.token !== 'string') return null;
  return { token: candidate.token };
}

/**
 * Resolves with the parsed auth message, or `null` if the window elapses
 * first or the first message isn't a well-formed auth message. Attaches
 * its listener synchronously (before returning), so no message arriving
 * immediately after the upgrade can be missed — see @fastify/websocket's
 * "Attaching event handlers" guidance.
 */
export function waitForAuthMessage(
  socket: WebSocket,
  timeoutMs: number,
): Promise<FirstAuthMessage | null> {
  return new Promise((resolve) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.removeListener('message', onMessage);
      resolve(null);
    }, timeoutMs);

    function onMessage(raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('message', onMessage);

      if (isBinary) {
        resolve(null);
        return;
      }
      const text = Buffer.isBuffer(raw)
        ? raw.toString('utf8')
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString('utf8')
          : Buffer.from(raw).toString('utf8');
      resolve(parseAuthMessage(text));
    }

    socket.once('message', onMessage);
  });
}
