import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArachnidPdqClient, HashLookupError } from '../src/arachnid-client.js';
import type { LookupResult, PdqHash, PdqLookup, Verdict, VerdictCache } from '../src/contract.js';
import { PDQ_CHECK_SOURCE, PdqKnownMaterialCheck } from '../src/pdq-known-material-check.js';
import { InMemoryVerdictCache } from '../src/verdict-cache.js';
import { hashOf } from './helpers/fixtures.js';
import { startStubArachnid, type StubArachnid } from './helpers/stub-arachnid.js';

const DAY = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 1000;

describe('PdqKnownMaterialCheck against the local stub', () => {
  let stub: StubArachnid;
  let check: PdqKnownMaterialCheck;

  beforeEach(async () => {
    stub = await startStubArachnid(
      new Map([
        [hashOf(1), { classification: 'csam', match_type: 'exact' }],
        [hashOf(2), { classification: 'csam', match_type: 'near' }],
        [hashOf(3), { classification: 'test', match_type: 'exact' }],
      ])
    );
    check = new PdqKnownMaterialCheck({
      lookup: new ArachnidPdqClient({ baseUrl: stub.baseUrl, authorization: () => 'PLACEHOLDER_NOT_A_CREDENTIAL' }),
      cache: new InMemoryVerdictCache({ negativeTtlMs: DAY }),
      timeoutMs: TIMEOUT_MS,
    });
  });

  afterEach(async () => {
    await stub.close();
  });

  it('declares itself a blocking media check', () => {
    expect(check.kind).toBe('media');
    expect(check.blocking).toBe(true);
  });

  it('answers a batch with one verdict per hash, in order', async () => {
    const asked = [hashOf(4), hashOf(1), hashOf(2), hashOf(3)];
    const verdicts = await check.runBatch(asked);
    expect(verdicts).toEqual([
      { classification: 'no-known-match', source: PDQ_CHECK_SOURCE, evidence: hashOf(4) },
      { classification: 'csam', matchType: 'exact', source: PDQ_CHECK_SOURCE, evidence: hashOf(1) },
      { classification: 'csam', matchType: 'near', source: PDQ_CHECK_SOURCE, evidence: hashOf(2) },
      { classification: 'test', matchType: 'exact', source: PDQ_CHECK_SOURCE, evidence: hashOf(3) },
    ]);
    expect(stub.requests).toHaveLength(1);
  });

  it('asks about a repeated hash once and answers every occurrence', async () => {
    const verdicts = await check.runBatch([hashOf(1), hashOf(1)]);
    expect(verdicts).toHaveLength(2);
    expect(JSON.parse(stub.requests[0]?.body ?? '{}')).toEqual({ hashes: [hashOf(1)] });
  });

  it('answers a hash seen once from the cache without a second call', async () => {
    await check.runBatch([hashOf(1), hashOf(4)]);
    const again = await check.runBatch([hashOf(1), hashOf(4)]);
    expect(again.map((v) => v.classification)).toEqual(['csam', 'no-known-match']);
    expect(stub.requests).toHaveLength(1);
  });

  it('asks only about the hashes the cache cannot answer', async () => {
    await check.runBatch([hashOf(1)]);
    await check.runBatch([hashOf(1), hashOf(5)]);
    expect(stub.requests).toHaveLength(2);
    expect(JSON.parse(stub.requests[1]?.body ?? '{}')).toEqual({ hashes: [hashOf(5)] });
  });

  it('yields unavailable within the timeout when the stub never answers, not a hang', async () => {
    stub.mode = 'never-answer';
    const started = performance.now();
    const verdicts = await check.runBatch([hashOf(1), hashOf(4)]);
    const elapsed = performance.now() - started;
    expect(verdicts.map((v) => v.classification)).toEqual(['unavailable', 'unavailable']);
    expect(elapsed).toBeLessThan(TIMEOUT_MS + 500);
  });

  it('does not cache unavailable, so the next call asks again', async () => {
    stub.mode = 'never-answer';
    await check.runBatch([hashOf(1)]);
    stub.mode = 'answer';
    const [verdict] = await check.runBatch([hashOf(1)]);
    expect(verdict?.classification).toBe('csam');
  });

  it('yields unavailable on a server error', async () => {
    stub.mode = 'server-error';
    expect((await check.run(hashOf(1))).classification).toBe('unavailable');
  });

  it('answers a single subject through run()', async () => {
    expect(await check.run(hashOf(2))).toEqual({
      classification: 'csam',
      matchType: 'near',
      source: PDQ_CHECK_SOURCE,
      evidence: hashOf(2),
    });
  });
});

function lookupOf(fn: (hashes: readonly PdqHash[], signal: AbortSignal) => Promise<ReadonlyMap<PdqHash, LookupResult>>): PdqLookup & { calls: (readonly PdqHash[])[] } {
  const calls: (readonly PdqHash[])[] = [];
  return {
    calls,
    lookup: (hashes, signal) => {
      calls.push(hashes);
      return fn(hashes, signal);
    },
  };
}

describe('PdqKnownMaterialCheck with an injected lookup', () => {
  const cache = (): InMemoryVerdictCache => new InMemoryVerdictCache({ negativeTtlMs: DAY });

  it('bounds a lookup that ignores its abort signal', async () => {
    const lookup = lookupOf(() => new Promise(() => undefined));
    const check = new PdqKnownMaterialCheck({ lookup, cache: cache(), timeoutMs: 50 });
    const started = performance.now();
    expect((await check.run(hashOf(1))).classification).toBe('unavailable');
    expect(performance.now() - started).toBeLessThan(550);
  });

  it('aborts the signal it handed the lookup when the budget runs out', async () => {
    let seen: AbortSignal | undefined;
    const lookup = lookupOf((_h, signal) => {
      seen = signal;
      return new Promise(() => undefined);
    });
    const check = new PdqKnownMaterialCheck({ lookup, cache: cache(), timeoutMs: 20 });
    await check.run(hashOf(1));
    expect(seen?.aborted).toBe(true);
  });

  it('yields unavailable for a hash the answer leaves out', async () => {
    const lookup = lookupOf(() => Promise.resolve(new Map([[hashOf(1), { classification: 'no-known-match' as const }]])));
    const check = new PdqKnownMaterialCheck({ lookup, cache: cache(), timeoutMs: 100 });
    const verdicts = await check.runBatch([hashOf(1), hashOf(2)]);
    expect(verdicts.map((v) => v.classification)).toEqual(['no-known-match', 'unavailable']);
  });

  it('yields unavailable when the lookup rejects', async () => {
    const lookup = lookupOf(() => Promise.reject(new Error('down')));
    const check = new PdqKnownMaterialCheck({ lookup, cache: cache(), timeoutMs: 100 });
    expect((await check.run(hashOf(1))).classification).toBe('unavailable');
  });

  it('reports a fixed outcome for each way a lookup fails, never the error text', async () => {
    const reported: string[] = [];
    const failures = [
      new HashLookupError('http-401'),
      new HashLookupError('redirect-refused'),
      new Error('TEST_SENTINEL_ERROR_TEXT'),
      Object.assign(new Error('TEST_SENTINEL_ERROR_TEXT'), { name: 'AbortError' }),
    ];
    for (const failure of failures) {
      const lookup = lookupOf(() => Promise.reject(failure));
      const check = new PdqKnownMaterialCheck({
        lookup,
        cache: cache(),
        timeoutMs: 100,
        onLookupFailure: (outcome) => reported.push(outcome),
      });
      expect((await check.run(hashOf(1))).classification).toBe('unavailable');
    }

    expect(reported).toEqual(['http-401', 'redirect-refused', 'lookup-error', 'timeout']);
  });

  it('reports a lookup that outruns the budget as a timeout', async () => {
    const reported: string[] = [];
    const lookup = lookupOf(() => new Promise(() => undefined));
    const check = new PdqKnownMaterialCheck({
      lookup,
      cache: cache(),
      timeoutMs: 30,
      onLookupFailure: (outcome) => reported.push(outcome),
    });

    await check.run(hashOf(1));

    expect(reported).toEqual(['timeout']);
  });

  it('still answers unavailable when the report itself throws', async () => {
    const lookup = lookupOf(() => Promise.reject(new HashLookupError('http-401')));
    const check = new PdqKnownMaterialCheck({
      lookup,
      cache: cache(),
      timeoutMs: 100,
      onLookupFailure: () => {
        throw new Error('log sink down');
      },
    });

    expect((await check.run(hashOf(1))).classification).toBe('unavailable');
  });

  it('splits a large batch into chunks and asks them concurrently, under one timeout', async () => {
    const lookup = lookupOf((hashes) =>
      new Promise((resolve) =>
        setTimeout(() => resolve(new Map(hashes.map((h) => [h, { classification: 'no-known-match' as const }]))), 20)
      )
    );
    const check = new PdqKnownMaterialCheck({ lookup, cache: cache(), timeoutMs: 1000, maxBatchSize: 2 });
    const asked = [1, 2, 3, 4, 5].map(hashOf);
    const verdicts = await check.runBatch(asked);
    expect(lookup.calls.map((c) => c.length)).toEqual([2, 2, 1]);
    expect(verdicts.every((v) => v.classification === 'no-known-match')).toBe(true);
  });

  it('still answers when the cache cannot be read or written', async () => {
    const broken: VerdictCache = {
      get: () => Promise.reject(new Error('cache down')),
      put: () => Promise.reject(new Error('cache down')),
    };
    const lookup = lookupOf(() => Promise.resolve(new Map([[hashOf(1), { classification: 'csam' as const, matchType: 'exact' as const }]])));
    const check = new PdqKnownMaterialCheck({ lookup, cache: broken, timeoutMs: 100 });
    const verdict: Verdict = await check.run(hashOf(1));
    expect(verdict.classification).toBe('csam');
  });

  it('treats a cache that never answers as a miss, and a write that never settles as dropped', async () => {
    const hung: VerdictCache = { get: () => new Promise(() => undefined), put: () => new Promise(() => undefined) };
    const lookup = lookupOf(() => Promise.resolve(new Map([[hashOf(1), { classification: 'csam' as const, matchType: 'exact' as const }]])));
    const check = new PdqKnownMaterialCheck({ lookup, cache: hung, timeoutMs: 100, cacheTimeoutMs: 30 });
    const started = performance.now();
    expect((await check.run(hashOf(1))).classification).toBe('csam');
    expect(performance.now() - started).toBeLessThan(500);
    expect(lookup.calls).toHaveLength(1);
  });

  it('bounds a batch against a hung cache by one timeoutMs budget', async () => {
    const hashes = Array.from({ length: 100 }, (_, index) => hashOf(index + 1));
    const hung: VerdictCache = { get: () => new Promise(() => undefined), put: () => new Promise(() => undefined) };
    const lookup = lookupOf((asked) => Promise.resolve(new Map(asked.map((hash) => [hash, { classification: 'no-known-match' as const }]))));
    const check = new PdqKnownMaterialCheck({ lookup, cache: hung, timeoutMs: 400, cacheTimeoutMs: 30 });
    const started = performance.now();
    const verdicts = await check.runBatch(hashes);
    const elapsed = performance.now() - started;
    expect(verdicts).toHaveLength(100);
    expect(verdicts.map((verdict) => verdict.evidence)).toEqual(hashes);
    expect(verdicts.every((verdict) => verdict.classification === 'no-known-match')).toBe(true);
    expect(elapsed).toBeLessThan(400 + 200);
  }, 15_000);

  it('yields unavailable for a whole batch when a hung cache and a hung lookup share one budget', async () => {
    const hashes = Array.from({ length: 100 }, (_, index) => hashOf(index + 1));
    const hung: VerdictCache = { get: () => new Promise(() => undefined), put: () => new Promise(() => undefined) };
    const lookup = lookupOf(() => new Promise(() => undefined));
    const check = new PdqKnownMaterialCheck({ lookup, cache: hung, timeoutMs: 400, cacheTimeoutMs: 30 });
    const started = performance.now();
    const verdicts = await check.runBatch(hashes);
    const elapsed = performance.now() - started;
    expect(verdicts).toHaveLength(100);
    expect(verdicts.every((verdict) => verdict.classification === 'unavailable')).toBe(true);
    expect(elapsed).toBeLessThan(400 + 200);
  }, 15_000);

  it('gives the lookup only the budget left after the cache reads', async () => {
    const hashes = Array.from({ length: 20 }, (_, index) => hashOf(index + 1));
    const hung: VerdictCache = { get: () => new Promise(() => undefined), put: () => new Promise(() => undefined) };
    const lookup = lookupOf(() => new Promise(() => undefined));
    const check = new PdqKnownMaterialCheck({ lookup, cache: hung, timeoutMs: 400, cacheTimeoutMs: 250 });
    const started = performance.now();
    const verdicts = await check.runBatch(hashes);
    const elapsed = performance.now() - started;
    expect(verdicts).toHaveLength(20);
    expect(verdicts.every((verdict) => verdict.classification === 'unavailable')).toBe(true);
    expect(elapsed).toBeLessThan(400 + 150);
  }, 15_000);

  it('yields unavailable and skips the lookup when cache reads use the whole budget', async () => {
    const hashes = Array.from({ length: 20 }, (_, index) => hashOf(index + 1));
    const hung: VerdictCache = { get: () => new Promise(() => undefined), put: () => new Promise(() => undefined) };
    const lookup = lookupOf((asked) => Promise.resolve(new Map(asked.map((hash) => [hash, { classification: 'no-known-match' as const }]))));
    const check = new PdqKnownMaterialCheck({ lookup, cache: hung, timeoutMs: 100, cacheTimeoutMs: 5000 });
    vi.useFakeTimers();
    let pending: Promise<readonly Verdict[]>;
    let elapsed: number;
    try {
      const started = performance.now();
      pending = check.runBatch(hashes);
      await vi.advanceTimersByTimeAsync(100);
      elapsed = performance.now() - started;
    } finally {
      // Restored before awaiting, so a batch that never settles on the fake clock cannot leak fake timers into later tests.
      vi.useRealTimers();
    }
    const verdicts = await pending;
    expect(verdicts).toHaveLength(20);
    expect(verdicts.every((verdict) => verdict.classification === 'unavailable')).toBe(true);
    expect(lookup.calls).toHaveLength(0);
    expect(elapsed).toBeLessThanOrEqual(100);
  }, 2_000);

  it('serves stored csam verdicts from the cache and asks the lookup only about the rest, under one budget', async () => {
    const numbers = Array.from({ length: 100 }, (_, index) => index + 1);
    const hashes = numbers.map((n) => hashOf(n));
    const storedCsam = new Map<PdqHash, Verdict>(
      numbers
        .filter((n) => n % 2 === 0)
        .map((n) => [hashOf(n), { classification: 'csam', matchType: 'exact', source: PDQ_CHECK_SOURCE, evidence: hashOf(n) }])
    );
    const cacheWithStoredHits: VerdictCache = {
      get: (hash) => (storedCsam.has(hash) ? Promise.resolve(storedCsam.get(hash)) : new Promise(() => undefined)),
      put: () => new Promise(() => undefined),
    };
    const lookup = lookupOf((asked) => Promise.resolve(new Map(asked.map((hash) => [hash, { classification: 'no-known-match' as const }]))));
    const check = new PdqKnownMaterialCheck({ lookup, cache: cacheWithStoredHits, timeoutMs: 400, cacheTimeoutMs: 30 });
    const started = performance.now();
    const verdicts = await check.runBatch(hashes);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(400 + 200);
    expect(verdicts.map((verdict) => verdict.evidence)).toEqual(hashes);
    verdicts.forEach((verdict, index) => {
      const expected = (index + 1) % 2 === 0 ? 'csam' : 'no-known-match';
      expect(verdict.classification).toBe(expected);
    });
    const oddHashes = numbers.filter((n) => n % 2 === 1).map((n) => hashOf(n));
    expect(lookup.calls).toHaveLength(1);
    expect(lookup.calls[0]).toEqual(oddHashes);
  }, 15_000);

  it('refuses a timeout or batch size that does not bound anything', () => {
    const lookup = lookupOf(() => Promise.resolve(new Map()));
    for (const timeoutMs of [0, -1, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(() => new PdqKnownMaterialCheck({ lookup, cache: cache(), timeoutMs })).toThrow(RangeError);
    }
    for (const maxBatchSize of [0, 1.5, -2]) {
      expect(() => new PdqKnownMaterialCheck({ lookup, cache: cache(), timeoutMs: 10, maxBatchSize })).toThrow(RangeError);
    }
    for (const cacheTimeoutMs of [0, Number.POSITIVE_INFINITY]) {
      expect(() => new PdqKnownMaterialCheck({ lookup, cache: cache(), timeoutMs: 10, cacheTimeoutMs })).toThrow(RangeError);
    }
  });

  it('answers an empty batch without asking anything', async () => {
    const lookup = lookupOf(() => Promise.resolve(new Map()));
    const check = new PdqKnownMaterialCheck({ lookup, cache: cache(), timeoutMs: 10 });
    expect(await check.runBatch([])).toEqual([]);
    expect(lookup.calls).toHaveLength(0);
  });
});

describe('PdqKnownMaterialCheck lookup outcomes', () => {
  it('reports success for every answer, matched or not, and failure with its outcome', async () => {
    const events: string[] = [];
    let mode: 'answer' | 'http' = 'answer';
    const lookup: PdqLookup = {
      lookup: async () => {
        if (mode === 'http') throw new HashLookupError('http-503');
        return new Map([[hashOf(1), { classification: 'no-known-match' as const }]]);
      },
    };
    const check = new PdqKnownMaterialCheck({
      lookup,
      cache: new InMemoryVerdictCache({ negativeTtlMs: DAY }),
      timeoutMs: 1000,
      onLookupFailure: (outcome) => events.push(`fail:${outcome}`),
      onLookupSuccess: () => events.push('ok'),
    });
    await check.runBatch([hashOf(1)]);
    mode = 'http';
    await check.runBatch([hashOf(2)]);
    expect(events).toEqual(['ok', 'fail:http-503']);
  });

  it('counts an answer with nothing in it as a failure, not a success', async () => {
    const events: string[] = [];
    const lookup: PdqLookup = { lookup: async () => new Map() };
    const check = new PdqKnownMaterialCheck({
      lookup,
      cache: new InMemoryVerdictCache({ negativeTtlMs: DAY }),
      timeoutMs: 1000,
      onLookupFailure: (outcome) => events.push(`fail:${outcome}`),
      onLookupSuccess: () => events.push('ok'),
    });
    const verdicts = await check.runBatch([hashOf(1)]);
    expect(events).toEqual(['fail:unreadable-answer']);
    expect(verdicts[0]?.classification).toBe('unavailable');
  });

  it('reports a timeout as a failure and no success', async () => {
    const events: string[] = [];
    const lookup: PdqLookup = { lookup: () => new Promise<never>(() => undefined) };
    const check = new PdqKnownMaterialCheck({
      lookup,
      cache: new InMemoryVerdictCache({ negativeTtlMs: DAY }),
      timeoutMs: 20,
      onLookupFailure: (outcome) => events.push(`fail:${outcome}`),
      onLookupSuccess: () => events.push('ok'),
    });
    await check.runBatch([hashOf(1)]);
    expect(events).toEqual(['fail:timeout']);
  });
});
