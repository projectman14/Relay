import { describe, expect, it } from 'vitest';

import { EventDeduper } from './dedup.js';

describe('EventDeduper', () => {
  it('reports a genuinely new key as not-a-duplicate', () => {
    const dedup = new EventDeduper();
    expect(dedup.hasSeenAndMark('evt_1')).toBe(false);
  });

  it('reports the same key seen again within the TTL as a duplicate', () => {
    const dedup = new EventDeduper();
    dedup.hasSeenAndMark('evt_1');
    expect(dedup.hasSeenAndMark('evt_1')).toBe(true);
  });

  it('treats different keys independently', () => {
    const dedup = new EventDeduper();
    dedup.hasSeenAndMark('evt_1');
    expect(dedup.hasSeenAndMark('evt_2')).toBe(false);
  });

  it('expires an entry after its TTL elapses', () => {
    let now = 1000;
    const dedup = new EventDeduper({ ttlMs: 100, now: () => now });

    dedup.hasSeenAndMark('evt_1');
    now += 50;
    expect(dedup.hasSeenAndMark('evt_1')).toBe(true); // still within TTL (and re-marks)

    now += 200; // now well past the TTL from the last mark
    expect(dedup.hasSeenAndMark('evt_1')).toBe(false);
  });

  it('bounds memory: evicts the oldest entry once maxSize is exceeded', () => {
    const dedup = new EventDeduper({ maxSize: 3 });
    dedup.hasSeenAndMark('evt_1');
    dedup.hasSeenAndMark('evt_2');
    dedup.hasSeenAndMark('evt_3');
    expect(dedup.size).toBe(3);

    dedup.hasSeenAndMark('evt_4'); // evicts evt_1
    expect(dedup.size).toBe(3);
    expect(dedup.hasSeenAndMark('evt_1')).toBe(false); // forgotten — treated as new again
  });

  it('never grows past maxSize even under sustained new keys', () => {
    const dedup = new EventDeduper({ maxSize: 10 });
    for (let i = 0; i < 1000; i++) {
      dedup.hasSeenAndMark(`evt_${i}`);
    }
    expect(dedup.size).toBeLessThanOrEqual(10);
  });
});
