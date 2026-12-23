import { readFile, rename, rm, writeFile } from 'node:fs/promises';

export const HASH_SOURCE_GAUGE = 'safety_hash_source_up';

export class HashSourceGaugeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HashSourceGaugeError';
  }
}

/** A node_exporter textfile holding one gauge: 1 while the hash source is up, 0 once it is down. */
export function renderHashSourceGauge(up: boolean): string {
  return [
    `# HELP ${HASH_SOURCE_GAUGE} 1 while the hash source answers lookups, 0 after consecutive failures.`,
    `# TYPE ${HASH_SOURCE_GAUGE} gauge`,
    `${HASH_SOURCE_GAUGE} ${up ? '1' : '0'}`,
    '',
  ].join('\n');
}

/**
 * The state a restarted service starts in: down only when the file it left says the source was down.
 * A file that is absent starts up, since nothing has failed yet. A file that cannot be read stops the
 * start, because guessing "up" would resolve a page the service has not yet seen answered.
 */
export async function readStartingState(path: string): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return true;
    throw new HashSourceGaugeError(`hash source gauge: ${path} cannot be read`);
  }
  return !new RegExp(`^${HASH_SOURCE_GAUGE} 0$`, 'm').test(text);
}

/** Replaces the file whole or not at all, so a reader sees the old text or the new, never a part. */
export async function writeTextfileAtomic(path: string, text: string): Promise<void> {
  // The temporary name must not end in .prom, or the collector could read it half-written.
  const temporary = `${path}.${String(process.pid)}.tmp`;
  try {
    await writeFile(temporary, text, { mode: 0o644 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface HashSourceGaugeOptions {
  /** Consecutive failed lookups before the gauge reads 0. A success always reads 1 again. */
  readonly failuresBeforeDown: number;
  /** Writes the state. Called once at start, then only when the state changes. */
  readonly publish: (up: boolean) => Promise<void>;
  /** Called with the reason when a change could not be written. The gauge keeps its state either way. */
  readonly onPublishError: (reason: string) => void;
}

/**
 * Holds the hash source's state. It starts up: nothing has failed yet. Only lookups
 * move it, so with no traffic it keeps its last state, and a source that is down
 * while nothing asks it is seen at the next lookup, not before.
 */
export class HashSourceGauge {
  readonly #failuresBeforeDown: number;
  readonly #publish: (up: boolean) => Promise<void>;
  readonly #onPublishError: (reason: string) => void;
  /** The state lookups want. Updated at once, so the latest change wins the queue. */
  #desired = true;
  /** The state the file holds: set only after a write succeeds, so a failed write is tried again. */
  #written: boolean | undefined = undefined;
  #consecutiveFailures = 0;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: HashSourceGaugeOptions) {
    if (!Number.isInteger(options.failuresBeforeDown) || options.failuresBeforeDown < 1) {
      throw new RangeError('failuresBeforeDown must be a positive integer');
    }
    this.#failuresBeforeDown = options.failuresBeforeDown;
    this.#publish = options.publish;
    this.#onPublishError = options.onPublishError;
  }

  /**
   * Sets the starting state, from readStartingState, and writes it so the file exists before the
   * first lookup. A failure here is thrown.
   */
  start(startingUp: boolean): Promise<void> {
    this.#desired = startingUp;
    return this.#write();
  }

  recordSuccess(): void {
    this.#consecutiveFailures = 0;
    this.#set(true);
  }

  recordFailure(): void {
    this.#consecutiveFailures += 1;
    if (this.#consecutiveFailures >= this.#failuresBeforeDown) this.#set(false);
  }

  #set(up: boolean): void {
    this.#desired = up;
    // A file that already holds this state needs no write; one that does not is written again here.
    if (up === this.#written) return;
    this.#write().catch((error: unknown) => {
      try {
        this.#onPublishError(error instanceof Error ? error.message : 'unknown error');
      } catch {
        // A log that cannot be written must not change a verdict.
      }
    });
  }

  /**
   * Writes the state wanted at the time the write runs, in queue order. The remembered state moves
   * only on success, so a failed write leaves the file's old state recorded and the next change retries.
   */
  #write(): Promise<void> {
    const written = this.#queue.then(async () => {
      const target = this.#desired;
      if (target === this.#written) return;
      await this.#publish(target);
      this.#written = target;
    });
    this.#queue = written.catch(() => undefined);
    return written;
  }
}
