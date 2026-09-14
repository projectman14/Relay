import { describe, expect, it } from 'vitest';

import { classifyDeliveryResult, type DeliveryResult } from './classification.js';

function httpResult(statusCode: number): DeliveryResult {
  return { kind: 'http_response', statusCode };
}

describe('classifyDeliveryResult', () => {
  it.each([200, 201, 204, 299])('classifies %i as success', (statusCode) => {
    expect(classifyDeliveryResult(httpResult(statusCode))).toEqual({ kind: 'success' });
  });

  it.each([400, 401, 404, 409])('classifies %i as terminal_failure', (statusCode) => {
    const outcome = classifyDeliveryResult(httpResult(statusCode));
    expect(outcome.kind).toBe('terminal_failure');
  });

  it.each([408, 425, 429])('classifies %i as retryable_failure', (statusCode) => {
    const outcome = classifyDeliveryResult(httpResult(statusCode));
    expect(outcome.kind).toBe('retryable_failure');
  });

  it.each([500, 502, 503, 504])('classifies %i as retryable_failure', (statusCode) => {
    const outcome = classifyDeliveryResult(httpResult(statusCode));
    expect(outcome.kind).toBe('retryable_failure');
  });

  it('classifies a network error as retryable_failure', () => {
    const outcome = classifyDeliveryResult({ kind: 'network_error' });
    expect(outcome.kind).toBe('retryable_failure');
  });

  it('classifies a timeout as retryable_failure', () => {
    const outcome = classifyDeliveryResult({ kind: 'timeout' });
    expect(outcome.kind).toBe('retryable_failure');
  });

  it('classifies an unlisted 3xx as terminal_failure (Relay does not follow redirects)', () => {
    const outcome = classifyDeliveryResult(httpResult(301));
    expect(outcome.kind).toBe('terminal_failure');
  });
});
