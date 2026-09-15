import { describe, expect, it } from 'vitest';

import { buildOutboundHeaders } from './header-filter.js';

describe('buildOutboundHeaders', () => {
  it('forwards ordinary webhook headers, lowercased', () => {
    const headers = buildOutboundHeaders({
      eventHeaders: { 'X-GitHub-Event': 'push', 'X-Custom-Id': '123' },
      contentType: 'application/json',
      deliveryId: 'd1',
      eventId: 'e1',
      attemptNumber: 1,
    });

    expect(headers['x-github-event']).toBe('push');
    expect(headers['x-custom-id']).toBe('123');
  });

  it('joins multi-value headers with a comma', () => {
    const headers = buildOutboundHeaders({
      eventHeaders: { 'x-multi': ['a', 'b'] },
      contentType: null,
      deliveryId: 'd1',
      eventId: 'e1',
      attemptNumber: 1,
    });

    expect(headers['x-multi']).toBe('a, b');
  });

  it.each(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer'])(
    'strips the hop-by-hop header %s',
    (name) => {
      const headers = buildOutboundHeaders({
        eventHeaders: { [name]: 'value' },
        contentType: null,
        deliveryId: 'd1',
        eventId: 'e1',
        attemptNumber: 1,
      });
      expect(headers[name]).toBeUndefined();
    },
  );

  it.each(['authorization', 'cookie', 'host', 'content-length', 'x-relay-signature', 'expect'])(
    'strips the sensitive/internal header %s',
    (name) => {
      const headers = buildOutboundHeaders({
        eventHeaders: { [name]: 'value' },
        contentType: null,
        deliveryId: 'd1',
        eventId: 'e1',
        attemptNumber: 1,
      });
      expect(headers[name]).toBeUndefined();
    },
  );

  it('strips x-forwarded-* and forwarded headers', () => {
    const headers = buildOutboundHeaders({
      eventHeaders: { 'x-forwarded-for': '1.2.3.4', forwarded: 'for=1.2.3.4' },
      contentType: null,
      deliveryId: 'd1',
      eventId: 'e1',
      attemptNumber: 1,
    });
    expect(headers['x-forwarded-for']).toBeUndefined();
    expect(headers.forwarded).toBeUndefined();
  });

  it('sets content-type from the event, defaulting to application/octet-stream', () => {
    expect(
      buildOutboundHeaders({
        eventHeaders: {},
        contentType: 'application/json',
        deliveryId: 'd1',
        eventId: 'e1',
        attemptNumber: 1,
      })['content-type'],
    ).toBe('application/json');

    expect(
      buildOutboundHeaders({
        eventHeaders: {},
        contentType: null,
        deliveryId: 'd1',
        eventId: 'e1',
        attemptNumber: 1,
      })['content-type'],
    ).toBe('application/octet-stream');
  });

  it('never lets an inbound content-type header override the tracked contentType', () => {
    const headers = buildOutboundHeaders({
      eventHeaders: { 'content-type': 'text/evil' },
      contentType: 'application/json',
      deliveryId: 'd1',
      eventId: 'e1',
      attemptNumber: 1,
    });
    expect(headers['content-type']).toBe('application/json');
  });

  it('adds Relay metadata headers', () => {
    const headers = buildOutboundHeaders({
      eventHeaders: {},
      contentType: null,
      deliveryId: 'delivery-abc',
      eventId: 'event-xyz',
      attemptNumber: 3,
    });

    expect(headers['x-relay-delivery-id']).toBe('delivery-abc');
    expect(headers['x-relay-event-id']).toBe('event-xyz');
    expect(headers['x-relay-attempt']).toBe('3');
    expect(headers['user-agent']).toBe('Relay-Webhook/1.0');
  });

  it('tolerates non-object eventHeaders defensively', () => {
    const headers = buildOutboundHeaders({
      eventHeaders: null,
      contentType: 'text/plain',
      deliveryId: 'd1',
      eventId: 'e1',
      attemptNumber: 1,
    });
    expect(headers['content-type']).toBe('text/plain');
  });
});
