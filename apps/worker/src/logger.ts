import { pino } from 'pino';

import type { Env } from './env.js';

export function createLogger(env: Env) {
  return pino({
    name: 'relay-worker',
    level: env.LOG_LEVEL,
    base: {
      service: 'relay-worker',
      env: env.NODE_ENV,
    },
    redact: {
      paths: ['*.signingSecret', '*.apiKey', '*.password'],
      censor: '[REDACTED]',
    },
    transport:
      env.NODE_ENV === 'development'
        ? { target: 'pino-pretty', options: { colorize: true } }
        : undefined,
  });
}
