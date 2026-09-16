/**
 * `relay listen` configuration resolution — docs/12-DEVELOPMENT.md /
 * README "relay listen". Precedence: CLI flags > environment variables >
 * defaults (never the other way around, and never silently required
 * values the user didn't need to think about — `--forward-to` and
 * `--api-key` have no default because there is no safe one; `--relay-url`
 * does, since local development against the default Docker Compose port
 * is the common case).
 */

import { validateForwardUrl } from './url-validation.js';

export const DEFAULT_RELAY_URL = 'http://localhost:8080';

export interface ListenCliOptions {
  forwardTo?: string;
  apiKey?: string;
  relayUrl?: string;
  json?: boolean;
  logLevel?: string;
}

export interface ListenConfig {
  sourceId: string;
  forwardTo: URL;
  apiKey: string;
  relayUrl: URL;
  /** Derived from `relayUrl` — `http`/`https` swapped for `ws`/`wss`,
   * pointed at the existing WebSocket endpoint (docs/05-API.md
   * "WebSocket"). Never a second endpoint. */
  wsUrl: URL;
  json: boolean;
  logLevel: string;
}

export class ConfigError extends Error {}

/** `undefined`/empty-string flags fall through to the next precedence
 * tier — Commander represents "not passed" as `undefined`, but an
 * explicitly empty `--api-key ""` should not silently pass either. */
function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

export function resolveListenConfig(
  sourceId: string,
  cli: ListenCliOptions,
  env: NodeJS.ProcessEnv = process.env,
): ListenConfig {
  if (!sourceId || sourceId.trim() === '') {
    throw new ConfigError('a source ID is required: relay listen <source-id>');
  }

  const apiKey = firstNonEmpty(cli.apiKey, env.RELAY_API_KEY);
  if (!apiKey) {
    throw new ConfigError('an API key is required: pass --api-key or set RELAY_API_KEY');
  }

  const forwardToRaw = cli.forwardTo;
  if (!forwardToRaw) {
    throw new ConfigError(
      '--forward-to is required, e.g. --forward-to http://localhost:3000/webhook',
    );
  }
  const forwardTo = validateForwardUrl(forwardToRaw);

  const relayUrlRaw = firstNonEmpty(cli.relayUrl, env.RELAY_URL) ?? DEFAULT_RELAY_URL;
  let relayUrl: URL;
  try {
    relayUrl = new URL(relayUrlRaw);
  } catch {
    throw new ConfigError(`--relay-url is not a valid URL: ${relayUrlRaw}`);
  }
  if (relayUrl.protocol !== 'http:' && relayUrl.protocol !== 'https:') {
    throw new ConfigError(`--relay-url must use http or https: ${relayUrlRaw}`);
  }

  const wsUrl = new URL(relayUrl.toString());
  wsUrl.protocol = relayUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  wsUrl.pathname = '/api/v1/events/stream';

  return {
    sourceId,
    forwardTo,
    apiKey,
    relayUrl,
    wsUrl,
    json: cli.json ?? env.LOG_FORMAT === 'json',
    logLevel: firstNonEmpty(cli.logLevel, env.LOG_LEVEL) ?? 'info',
  };
}
