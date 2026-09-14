import { pino } from 'pino';

import type { Env } from './env.js';

const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  '*.signingSecret',
  '*.apiKey',
  '*.password',
];

export function createLogger(env: Env) {
  return pino({
    name: 'relay-api',
    level: env.LOG_LEVEL,
    base: {
      service: 'relay-api',
      env: env.NODE_ENV,
    },
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
    transport:
      env.NODE_ENV === 'development'
        ? { target: 'pino-pretty', options: { colorize: true } }
        : undefined,
  });
}
