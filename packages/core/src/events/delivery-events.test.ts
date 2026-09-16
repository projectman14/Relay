import { describe, expect, it } from 'vitest';

import { createDeliveryEvent, isValidDeliveryEvent } from './delivery-events.js';

const NOW = new Date('2026-01-01T00:00:00.000Z');

const BASE_DATA = {
  id: 'del_1',
  eventId: 'evt_1',
  sourceId: 'src_1',
  destinationId: 'dest_1',
  status: 'succeeded' as const,
  attemptCount: 1,
};

describe('createDeliveryEvent', () => {
  it('builds a versioned, timestamped event', () => {
    const event = createDeliveryEvent('delivery.succeeded', BASE_DATA, NOW);
    expect(event).toEqual({
      version: 1,
      type: 'delivery.succeeded',
      timestamp: '2026-01-01T00:00:00.000Z',
      data: BASE_DATA,
    });
  });

  it('supports the optional replayedFrom field for delivery.replayed', () => {
    const event = createDeliveryEvent(
      'delivery.replayed',
      { ...BASE_DATA, status: 'pending', attemptCount: 0, replayedFrom: 'del_0' },
      NOW,
    );
    expect(event.data.replayedFrom).toBe('del_0');
  });
});

describe('isValidDeliveryEvent', () => {
  it('accepts a well-formed event', () => {
    const event = createDeliveryEvent('delivery.pending', BASE_DATA, NOW);
    expect(isValidDeliveryEvent(event)).toBe(true);
  });

  it('accepts a well-formed event round-tripped through JSON', () => {
    const event = createDeliveryEvent('delivery.dead', BASE_DATA, NOW);
    expect(isValidDeliveryEvent(JSON.parse(JSON.stringify(event)))).toBe(true);
  });

  it.each([
    null,
    undefined,
    42,
    'a string',
    [],
    {},
    { version: 2, type: 'delivery.pending', timestamp: '...', data: BASE_DATA },
    { version: 1, type: 'delivery.unknown', timestamp: '...', data: BASE_DATA },
    { version: 1, type: 'delivery.pending', timestamp: 123, data: BASE_DATA },
    { version: 1, type: 'delivery.pending', timestamp: '...', data: null },
    {
      version: 1,
      type: 'delivery.pending',
      timestamp: '...',
      data: { ...BASE_DATA, status: 'bogus' },
    },
    {
      version: 1,
      type: 'delivery.pending',
      timestamp: '...',
      data: { ...BASE_DATA, attemptCount: '1' },
    },
    {
      version: 1,
      type: 'delivery.pending',
      timestamp: '...',
      data: { ...BASE_DATA, replayedFrom: 42 },
    },
    {
      version: 1,
      type: 'delivery.pending',
      timestamp: '...',
      data: { ...BASE_DATA, sourceId: undefined },
    },
  ])('rejects malformed input: %j', (value) => {
    expect(isValidDeliveryEvent(value)).toBe(false);
  });
});
