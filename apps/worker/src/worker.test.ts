import { pino } from 'pino';
import { describe, expect, it } from 'vitest';

import { Worker } from './worker.js';

describe('Worker lifecycle', () => {
  it('starts and stops cleanly', () => {
    const worker = new Worker({
      db: {} as never,
      redis: {} as never,
      logger: pino({ level: 'silent' }),
    });

    expect(worker.isRunning).toBe(false);
    worker.start();
    expect(worker.isRunning).toBe(true);
    worker.stop();
    expect(worker.isRunning).toBe(false);
  });
});
