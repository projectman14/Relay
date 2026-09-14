import { describe, expect, it } from 'vitest';

import { isSchedulableStatus, isTerminalStatus } from './status.js';

describe('isTerminalStatus', () => {
  it.each([
    ['succeeded', true],
    ['failed', true],
    ['dead', true],
    ['pending', false],
    ['in_flight', false],
    ['paused', false],
  ] as const)('%s -> %s', (status, expected) => {
    expect(isTerminalStatus(status)).toBe(expected);
  });
});

describe('isSchedulableStatus', () => {
  it.each([
    ['pending', true],
    ['in_flight', false],
    ['succeeded', false],
    ['failed', false],
    ['dead', false],
    ['paused', false],
  ] as const)('%s -> %s', (status, expected) => {
    expect(isSchedulableStatus(status)).toBe(expected);
  });
});
