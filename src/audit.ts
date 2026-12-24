import type { AuditRecord, AuditSink, Decision, PolicyContext, Verdict } from './contract.js';
import { parsePdqHash } from './pdq-hash.js';

/**
 * Builds a record field by field from the verdict, never by spreading it:
 * whatever else a verdict object happens to carry cannot reach the trail.
 * The hash is re-validated, so a value that is not a PDQ hash cannot either.
 */
export function toAuditRecord(
  at: Date,
  verdict: Verdict,
  decision: Decision,
  context: PolicyContext,
  quality?: number
): AuditRecord {
  const hash = parsePdqHash(verdict.evidence);
  if (hash === undefined) {
    throw new TypeError('refusing to audit evidence that is not a PDQ hash');
  }
  return {
    at: at.toISOString(),
    ...(quality === undefined ? {} : { quality }),
    estate: context.kind,
    hash,
    classification: verdict.classification,
    matchType: verdict.matchType ?? null,
    source: verdict.source,
    decision: copyDecision(decision),
  };
}

/** A copy built field by field, so nothing a decision object happens to carry travels with it. */
export function copyDecision(decision: Decision): Decision {
  switch (decision.action) {
    case 'allow':
      return { action: 'allow' };
    case 'hold':
      return { action: 'hold', reason: decision.reason };
    case 'refuse':
      return {
        action: 'refuse',
        tier: decision.tier,
        irreversible: decision.irreversible,
        control: decision.control,
        steps: [...decision.steps],
      };
  }
}

/** Writes one JSON line per record to an injected writer, such as an append-only file. */
export class JsonLinesAuditSink implements AuditSink {
  readonly #write: (line: string) => Promise<void> | void;

  constructor(write: (line: string) => Promise<void> | void) {
    this.#write = write;
  }

  async record(entry: AuditRecord): Promise<void> {
    await this.#write(`${JSON.stringify(entry)}\n`);
  }
}

/** An ordinary lookup: a clean allow with no match. Anything else is a match or a hold and is kept whole. */
export function isOrdinaryLookup(entry: AuditRecord): boolean {
  return entry.decision.action === 'allow' && entry.classification === 'no-known-match' && entry.matchType === null;
}

/** Sends ordinary lookups to one writer and every other record to another. */
export class RoutedAuditSink implements AuditSink {
  readonly #lookups: (line: string) => Promise<void>;
  readonly #matches: (line: string) => Promise<void>;

  constructor(lookups: (line: string) => Promise<void>, matches: (line: string) => Promise<void>) {
    this.#lookups = lookups;
    this.#matches = matches;
  }

  async record(entry: AuditRecord): Promise<void> {
    const line = `${JSON.stringify(entry)}\n`;
    await (isOrdinaryLookup(entry) ? this.#lookups(line) : this.#matches(line));
  }
}
