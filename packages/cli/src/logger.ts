/**
 * Structured logging for the CLI — same `pino` library as `apps/api`/
 * `apps/worker` (CLAUDE.md "Implementation discipline": reuse the
 * existing stack rather than adding a second logging library). Pretty,
 * colorized, human-readable output by default (this is a developer-facing
 * terminal tool, not a server writing JSON lines for a log aggregator),
 * with a `--json` escape hatch (`LOG_FORMAT=json`) for piping into other
 * tooling.
 *
 * `redact` is defense-in-depth: every call site in this package is
 * expected to never pass a secret into a log field in the first place
 * (docs/06-SECURITY.md — never log API keys, secrets, Authorization
 * headers, webhook signing secrets, or raw payloads by default), but a
 * redact list catches an accidental future regression rather than
 * relying solely on code review forever.
 */

import { pino, type Logger } from 'pino';

export interface CliLoggerOptions {
  level?: string;
  json?: boolean;
}

export function createCliLogger(options: CliLoggerOptions = {}): Logger {
  const level = options.level ?? 'info';
  const json = options.json ?? process.env.LOG_FORMAT === 'json';

  return pino({
    level,
    redact: {
      paths: [
        'apiKey',
        'token',
        'authorization',
        '*.apiKey',
        '*.token',
        '*.authorization',
        'headers.authorization',
        'headers["x-api-key"]',
      ],
      censor: '[REDACTED]',
    },
    transport: json
      ? undefined
      : {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
        },
  });
}
