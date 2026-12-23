import { describe, expect, it } from 'vitest';
import { HashLimit } from '../src/host-limit.js';

const MINUTE = 60_000;
const DAY = 86_400_000;

function clockAt(start: number): { now: () => number; set: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    set: (ms) => {
      current = ms;
    },
  };
}

describe('HashLimit', () => {
  it('has room at the start and reports no wait', () => {
    const clock = clockAt(0);
    const limit = new HashLimit({ maxHashesPerMinute: 60, maxHashesPerDay: 100 }, clock.now);

    expect(limit.state()).toEqual({ waitMs: 0, full: [] });
  });

  it('fills the minute window at its limit and says how long to wait for it to expire', () => {
    const clock = clockAt(0);
    const limit = new HashLimit({ maxHashesPerMinute: 60, maxHashesPerDay: 100 }, clock.now);

    limit.record(59);
    expect(limit.state()).toEqual({ waitMs: 0, full: [] });
    limit.record(1);
    expect(limit.state()).toEqual({ waitMs: MINUTE, full: ['minute'] });

    clock.set(MINUTE - 1);
    expect(limit.state()).toEqual({ waitMs: 1, full: ['minute'] });
    clock.set(MINUTE);
    expect(limit.state()).toEqual({ waitMs: 0, full: [] });
  });

  it('starts a minute window at its first counted hash after it expired', () => {
    const clock = clockAt(0);
    const limit = new HashLimit({ maxHashesPerMinute: 60, maxHashesPerDay: 1000 }, clock.now);
    limit.record(60);

    clock.set(5 * MINUTE);
    limit.record(1);
    limit.record(59);
    expect(limit.state()).toEqual({ waitMs: MINUTE, full: ['minute'] });

    clock.set(6 * MINUTE - 1);
    expect(limit.state().full).toEqual(['minute']);
    clock.set(6 * MINUTE);
    expect(limit.state()).toEqual({ waitMs: 0, full: [] });
  });

  it('reports the day window on its own, after the minute window has expired', () => {
    const clock = clockAt(0);
    const limit = new HashLimit({ maxHashesPerMinute: 60, maxHashesPerDay: 100 }, clock.now);
    limit.record(50);

    clock.set(MINUTE);
    limit.record(50);

    expect(limit.state()).toEqual({ waitMs: DAY - MINUTE, full: ['day'] });
    clock.set(DAY);
    expect(limit.state()).toEqual({ waitMs: 0, full: [] });
  });

  it('reports both full windows, and waits for the longer of the two', () => {
    const clock = clockAt(0);
    const limit = new HashLimit({ maxHashesPerMinute: 10, maxHashesPerDay: 10 }, clock.now);
    limit.record(10);

    expect(limit.state()).toEqual({ waitMs: DAY, full: ['minute', 'day'] });
  });

  it('keeps counting a batch that takes it past a full window, so the window is still full after it', () => {
    const clock = clockAt(0);
    const limit = new HashLimit({ maxHashesPerMinute: 10, maxHashesPerDay: 100 }, clock.now);
    limit.record(8);
    limit.record(8);

    expect(limit.state()).toEqual({ waitMs: MINUTE, full: ['minute'] });
  });
});
