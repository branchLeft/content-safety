import { appendFile, readFile } from 'node:fs/promises';
import type { PdqHash, PdqLookup } from '../src/contract.js';
import { ArachnidPdqClient } from '../src/arachnid-client.js';
import { loadConfig, ConfigError } from '../src/config.js';
import { basicAuthorization, readSecretFile, SecretFileError } from '../src/credential.js';
import { parsePdqHash } from '../src/pdq-hash.js';

/**
 * The question: 32 zero bytes, base64. It is a flat field, not a hash of any
 * photograph, so it names no person and no picture.
 */
export const PROBE_FINGERPRINT_BASE64 = 'A'.repeat(43) + '=';

export type Outcome = 'match' | 'no-match' | 'error' | 'timeout';

export interface Answer {
  readonly outcome: Outcome;
  readonly ms: number;
}

export interface ProbeRecord {
  readonly at: string;
  readonly outcome: Outcome;
  readonly ms: number;
}

export interface Io {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const OUTCOMES: ReadonlySet<string> = new Set<Outcome>(['match', 'no-match', 'error', 'timeout']);
const LINE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) (match|no-match|error|timeout) (\d+)$/;

/**
 * Asks once and times it. A timer aborts the question at `limitMs`; the
 * abort is an outcome, not a crash. A lookup with no entry for the hash is
 * an error: it has no verdict.
 */
export async function askOnce(
  lookup: PdqLookup,
  hash: PdqHash,
  limitMs: number,
  clock: () => number = () => performance.now()
): Promise<Answer> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, limitMs);
  const started = clock();
  let outcome: Outcome;
  try {
    const result = await lookup.lookup([hash], controller.signal);
    const entry = result.get(hash);
    outcome = entry === undefined ? 'error' : entry.classification === 'no-known-match' ? 'no-match' : 'match';
  } catch {
    outcome = 'error';
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) outcome = 'timeout';
  return { outcome, ms: Math.round(clock() - started) };
}

export function formatLine(at: Date, answer: Answer): string {
  return `${at.toISOString()} ${answer.outcome} ${String(answer.ms)}\n`;
}

export function parseRecords(text: string): { readonly records: ProbeRecord[]; readonly malformed: number[] } {
  const records: ProbeRecord[] = [];
  const malformed: number[] = [];
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (line === '') return;
    const match = LINE.exec(line);
    if (match === null || !OUTCOMES.has(match[2] ?? '')) {
      malformed.push(index + 1);
      return;
    }
    records.push({ at: match[1] ?? '', outcome: match[2] as Outcome, ms: Number(match[3]) });
  });
  return { records, malformed };
}

/** Median: the middle value, or the mean of the two middle values. p95: nearest rank. */
export function summarise(records: readonly ProbeRecord[]): readonly string[] {
  if (records.length === 0) return ['count 0'];
  const sorted = records.map((r) => r.ms).sort((a, b) => a - b);
  const n = sorted.length;
  const middle = n % 2 === 1 ? (sorted[(n - 1) / 2] ?? 0) : ((sorted[n / 2 - 1] ?? 0) + (sorted[n / 2] ?? 0)) / 2;
  const p95 = sorted[Math.ceil(0.95 * n) - 1] ?? 0;
  const failures = records.filter((r) => r.outcome === 'error' || r.outcome === 'timeout').length;
  return [
    `count ${String(n)}`,
    `failures ${String(failures)}`,
    `median ${String(middle)}`,
    `p95 ${String(p95)}`,
    `worst ${String(sorted[n - 1] ?? 0)}`,
  ];
}

const USAGE = 'usage: ask --config FILE --out FILE | summary FILE';

export async function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  io: Io
): Promise<number> {
  const [command, ...rest] = argv;
  if (command === 'summary') {
    const file = rest[0];
    if (file === undefined) {
      io.err(USAGE);
      return 2;
    }
    const { records, malformed } = parseRecords(await readFile(file, 'utf8'));
    if (malformed.length > 0) {
      io.err(`refused: ${String(malformed.length)} malformed line(s), first at line ${String(malformed[0])}`);
      return 1;
    }
    for (const row of summarise(records)) io.out(row);
    return 0;
  }
  if (command !== 'ask') {
    io.err(USAGE);
    return 2;
  }
  const config = flag(rest, '--config') ?? (env.SAFETY_SERVICE_CONFIG || undefined);
  const out = flag(rest, '--out');
  if (config === undefined || out === undefined) {
    io.err(USAGE);
    return 2;
  }
  try {
    const loaded = await loadConfig(config);
    // Read exactly as the service reads them (service-runner.ts).
    const username = await readSecretFile(loaded.arachnid.usernameFile, 'hash source username');
    const password = await readSecretFile(loaded.arachnid.passwordFile, 'hash source password', {
      stripLineEndingOnly: true,
    });
    const authorization = basicAuthorization(username, password);
    const client = new ArachnidPdqClient({
      baseUrl: loaded.arachnid.baseUrl,
      authorization: () => authorization.reveal(),
    });
    const hash = parsePdqHash(PROBE_FINGERPRINT_BASE64);
    if (hash === undefined) throw new Error('probe fingerprint is not a PDQ hash');
    const answer = await askOnce(client, hash, loaded.arachnid.timeoutMs);
    await appendFile(out, formatLine(new Date(), answer));
    io.out(answer.outcome);
    return 0;
  } catch (error) {
    const known = error instanceof ConfigError || error instanceof SecretFileError;
    io.err(`refused: ${known ? error.message : error instanceof Error ? error.name : 'unknown error'}`);
    return 1;
  }
}

function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}
