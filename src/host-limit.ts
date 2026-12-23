import type { HostHashLimit } from './config.js';

/** The length of the minute window, in milliseconds. */
const MINUTE_MS = 60_000;
/** The length of the day window, in milliseconds. */
const DAY_MS = 86_400_000;

export type LimitWindow = 'minute' | 'day';

export interface HashLimitState {
  /** Milliseconds until every full window has expired; 0 when both windows have room. */
  readonly waitMs: number;
  /** The windows that are full now, the minute window first. */
  readonly full: readonly LimitWindow[];
}

interface Counter {
  readonly window: LimitWindow;
  readonly length: number;
  readonly max: number;
  /** When the window started counting. Undefined until the next counted hash after it last expired. */
  start: number | undefined;
  counted: number;
}

/**
 * Counts the hashes one host has had assessed, in a minute window and a day
 * window. Each window starts at the first hash counted after it last expired,
 * so an idle host never holds a window open.
 */
export class HashLimit {
  readonly #now: () => number;
  readonly #counters: readonly Counter[];

  constructor(limit: HostHashLimit, now: () => number) {
    this.#now = now;
    this.#counters = [
      { window: 'minute', length: MINUTE_MS, max: limit.maxHashesPerMinute, start: undefined, counted: 0 },
      { window: 'day', length: DAY_MS, max: limit.maxHashesPerDay, start: undefined, counted: 0 },
    ];
  }

  /**
   * Counts hashes that are about to be assessed. A window that is already full
   * still counts them: a leased batch is answered in full.
   */
  record(hashes: number): void {
    const now = this.#now();
    for (const counter of this.#counters) {
      expire(counter, now);
      counter.start ??= now;
      counter.counted += hashes;
    }
  }

  state(): HashLimitState {
    const now = this.#now();
    const full: LimitWindow[] = [];
    let waitMs = 0;
    for (const counter of this.#counters) {
      expire(counter, now);
      if (counter.start !== undefined && counter.counted >= counter.max) {
        full.push(counter.window);
        waitMs = Math.max(waitMs, counter.start + counter.length - now);
      }
    }
    return { waitMs, full };
  }
}

function expire(counter: Counter, now: number): void {
  if (counter.start !== undefined && now - counter.start >= counter.length) {
    counter.start = undefined;
    counter.counted = 0;
  }
}
