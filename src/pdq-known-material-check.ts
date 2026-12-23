import type { BatchCheck, PdqHash, PdqLookup, Verdict, VerdictCache } from './contract.js';
import { HashLookupError } from './arachnid-client.js';
import { assertBudget, millisecondsRemaining, withDeadline } from './deadline.js';

export const PDQ_CHECK_SOURCE = 'arachnid-shield-pdq';

export interface PdqKnownMaterialCheckOptions {
  readonly lookup: PdqLookup;
  readonly cache: VerdictCache;
  /**
   * The whole budget for one `runBatch` call, covering cache reads, the lookup and cache writes. Every hash
   * still waiting when it runs out is `unavailable`.
   */
  readonly timeoutMs: number;
  /** Hashes per request. Incidental: the published contract names no limit. */
  readonly maxBatchSize?: number;
  /**
   * Budget for one cache read or write, capped by what remains of `timeoutMs`. A read past it is a miss;
   * a write past it is dropped.
   */
  readonly cacheTimeoutMs?: number;
  /**
   * Called once for each lookup that fails, with a fixed outcome (`http-<status>`, `redirect-refused`,
   * `timeout` or `lookup-error`) and never the error text, so it is safe to log. The hashes are
   * `unavailable` either way; this only says why. A throw from it is ignored.
   */
  readonly onLookupFailure?: (outcome: string) => void;
  /** Called once for each lookup that answers, whether or not it matched anything. A throw from it is ignored. */
  readonly onLookupSuccess?: () => void;
}

const DEFAULT_MAX_BATCH = 100;
const DEFAULT_CACHE_TIMEOUT_MS = 250;

/**
 * Hash-only by construction: its subject is a `PdqHash`, so there is no
 * way to hand it bytes. Blocking, because a hash match is a comparison
 * against a known set rather than a judgement.
 */
export class PdqKnownMaterialCheck implements BatchCheck<PdqHash> {
  readonly kind = 'media' as const;
  readonly blocking = true as const;
  readonly #lookup: PdqLookup;
  readonly #cache: VerdictCache;
  readonly #timeoutMs: number;
  readonly #cacheTimeoutMs: number;
  readonly #maxBatch: number;
  readonly #onLookupFailure: ((outcome: string) => void) | undefined;
  readonly #onLookupSuccess: (() => void) | undefined;

  constructor(options: PdqKnownMaterialCheckOptions) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new RangeError('timeoutMs must be a positive, finite number of milliseconds');
    }
    const maxBatch = options.maxBatchSize ?? DEFAULT_MAX_BATCH;
    if (!Number.isInteger(maxBatch) || maxBatch < 1) {
      throw new RangeError('maxBatchSize must be a positive integer');
    }
    this.#lookup = options.lookup;
    this.#cache = options.cache;
    this.#timeoutMs = options.timeoutMs;
    this.#cacheTimeoutMs = assertBudget('cacheTimeoutMs', options.cacheTimeoutMs ?? DEFAULT_CACHE_TIMEOUT_MS);
    this.#maxBatch = maxBatch;
    this.#onLookupFailure = options.onLookupFailure;
    this.#onLookupSuccess = options.onLookupSuccess;
  }

  async run(subject: PdqHash): Promise<Verdict> {
    const [verdict] = await this.runBatch([subject]);
    return verdict ?? unavailable(subject);
  }

  async runBatch(subjects: readonly PdqHash[]): Promise<readonly Verdict[]> {
    const deadline = performance.now() + this.#timeoutMs;
    const known = new Map<PdqHash, Verdict>();
    const unique = [...new Set(subjects)];
    // Concurrent, so a hung cache costs one budget for the whole batch, not one per hash.
    const cached = await Promise.all(unique.map((hash) => this.#safeCacheGet(hash, deadline)));
    const misses: PdqHash[] = [];
    unique.forEach((hash, index) => {
      const verdict = cached[index];
      if (verdict === undefined) misses.push(hash);
      else known.set(hash, verdict);
    });
    const chunks: PdqHash[][] = [];
    for (let i = 0; i < misses.length; i += this.#maxBatch) {
      chunks.push(misses.slice(i, i + this.#maxBatch));
    }
    if (chunks.length > 0) {
      const lookupBudget = millisecondsRemaining(deadline);
      if (lookupBudget > 0) {
        // Concurrent, so a large batch is bounded by one budget rather than one per chunk.
        const answers = await Promise.all(chunks.map((chunk) => this.#ask(chunk, lookupBudget)));
        const verdicts = answers.flat();
        for (const verdict of verdicts) known.set(verdict.evidence, verdict);
        await Promise.all(verdicts.map((verdict) => this.#safeCachePut(verdict, deadline)));
      }
    }
    return subjects.map((hash) => known.get(hash) ?? unavailable(hash));
  }

  async #ask(hashes: readonly PdqHash[], budgetMs: number): Promise<readonly Verdict[]> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Aborting is not enough on its own: a lookup that ignores its signal
    // would still hang the caller, so the race resolves regardless.
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, budgetMs);
    });
    try {
      const answered = await Promise.race([this.#lookup.lookup(hashes, controller.signal), timedOut]);
      if (answered === null) {
        this.#report('timeout');
        return hashes.map(unavailable);
      }
      // An answer with nothing in it is what an unreadable body looks like, so it is a failure, not a success.
      if (answered.size === 0) this.#report('unreadable-answer');
      else this.#succeeded();
      return hashes.map((hash) => {
        const result = answered.get(hash);
        if (result === undefined) return unavailable(hash);
        const verdict: Verdict = {
          classification: result.classification,
          source: PDQ_CHECK_SOURCE,
          evidence: hash,
        };
        return result.matchType === undefined ? verdict : { ...verdict, matchType: result.matchType };
      });
    } catch (error) {
      this.#report(outcomeOf(error));
      return hashes.map(unavailable);
    } finally {
      clearTimeout(timer);
    }
  }

  #report(outcome: string): void {
    try {
      this.#onLookupFailure?.(outcome);
    } catch {
      // A log that cannot be written must not change a verdict.
    }
  }

  #succeeded(): void {
    try {
      this.#onLookupSuccess?.();
    } catch {
      // A gauge that cannot be told must not change a verdict.
    }
  }

  async #safeCacheGet(hash: PdqHash, deadline: number): Promise<Verdict | undefined> {
    const budgetMs = millisecondsRemaining(deadline, this.#cacheTimeoutMs);
    if (budgetMs === 0) return undefined;
    try {
      return await withDeadline(this.#cache.get(hash), budgetMs, 'cache read');
    } catch {
      return undefined;
    }
  }

  async #safeCachePut(verdict: Verdict, deadline: number): Promise<void> {
    const budgetMs = millisecondsRemaining(deadline, this.#cacheTimeoutMs);
    if (budgetMs === 0) return;
    try {
      await withDeadline(this.#cache.put(verdict), budgetMs, 'cache write');
    } catch {
      // A cache that cannot store only costs a repeat lookup next time.
    }
  }
}

function outcomeOf(error: unknown): string {
  if (error instanceof HashLookupError) return error.outcome;
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'timeout';
  return 'lookup-error';
}

function unavailable(hash: PdqHash): Verdict {
  return { classification: 'unavailable', source: PDQ_CHECK_SOURCE, evidence: hash };
}
