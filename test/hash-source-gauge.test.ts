import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HASH_SOURCE_GAUGE,
  HashSourceGauge,
  readStartingState,
  renderHashSourceGauge,
  writeTextfileAtomic,
} from '../src/hash-source-gauge.js';

interface Recorder {
  readonly published: boolean[];
  readonly errors: string[];
}

function gauge(failuresBeforeDown: number, recorder: Recorder): HashSourceGauge {
  return new HashSourceGauge({
    failuresBeforeDown,
    publish: async (up) => {
      recorder.published.push(up);
    },
    onPublishError: (reason) => recorder.errors.push(reason),
  });
}

function recorder(): Recorder {
  return { published: [], errors: [] };
}

describe('HashSourceGauge', () => {
  it('starts up and writes its starting state once', async () => {
    const seen = recorder();
    await gauge(3, seen).start(true);
    expect(seen.published).toEqual([true]);
  });

  it('starts down when it is told the source was down, so a restart does not resolve the page', async () => {
    const seen = recorder();
    const g = gauge(3, seen);
    await g.start(false);
    expect(seen.published).toEqual([false]);
    g.recordFailure();
    g.recordFailure();
    g.recordFailure();
    await settle();
    expect(seen.published).toEqual([false]);
    g.recordSuccess();
    await settle();
    expect(seen.published).toEqual([false, true]);
  });

  it('does not flap on one failure, and goes down on the configured consecutive run', async () => {
    const seen = recorder();
    const g = gauge(3, seen);
    await g.start(true);
    g.recordFailure();
    g.recordFailure();
    await settle();
    expect(seen.published).toEqual([true]);
    g.recordFailure();
    await settle();
    expect(seen.published).toEqual([true, false]);
  });

  it('resets the run on a success, so separated failures never reach the threshold', async () => {
    const seen = recorder();
    const g = gauge(3, seen);
    await g.start(true);
    g.recordFailure();
    g.recordFailure();
    g.recordSuccess();
    g.recordFailure();
    g.recordFailure();
    await settle();
    expect(seen.published).toEqual([true]);
  });

  it('comes back up on one success after going down, and writes only on change', async () => {
    const seen = recorder();
    const g = gauge(1, seen);
    await g.start(true);
    g.recordFailure();
    g.recordFailure();
    g.recordSuccess();
    g.recordSuccess();
    await settle();
    expect(seen.published).toEqual([true, false, true]);
  });

  it('ends on up when the source recovers while the down write is still going', async () => {
    const published: boolean[] = [];
    let release = (): void => undefined;
    const g = new HashSourceGauge({
      failuresBeforeDown: 1,
      publish: async (up) => {
        if (!up) await new Promise<void>((resolve) => (release = resolve));
        published.push(up);
      },
      onPublishError: () => undefined,
    });
    await g.start(true);
    g.recordFailure();
    await settle();
    g.recordSuccess();
    release();
    await settle();
    expect(published).toEqual([true, false, true]);
  });

  it('keeps its last state when no lookup happens', async () => {
    const seen = recorder();
    const g = gauge(1, seen);
    await g.start(true);
    await settle();
    expect(seen.published).toEqual([true]);
  });

  it('reports a write that failed and keeps counting', async () => {
    const seen = recorder();
    let calls = 0;
    const g = new HashSourceGauge({
      failuresBeforeDown: 1,
      publish: async (up) => {
        calls += 1;
        if (!up) throw new Error('disk full');
      },
      onPublishError: (reason) => seen.errors.push(reason),
    });
    await g.start(true);
    g.recordFailure();
    await settle();
    expect(seen.errors).toEqual(['disk full']);
    expect(calls).toBe(2);
  });

  it('retries a write that failed, at the next lookup, so the file does not keep the old state', async () => {
    const seen = recorder();
    let failNext = false;
    const g = new HashSourceGauge({
      failuresBeforeDown: 1,
      publish: async (up) => {
        if (failNext) {
          failNext = false;
          throw new Error('disk full');
        }
        seen.published.push(up);
      },
      onPublishError: (reason) => seen.errors.push(reason),
    });
    await g.start(true);
    failNext = true;
    g.recordFailure();
    await settle();
    expect(seen.errors).toEqual(['disk full']);
    expect(seen.published).toEqual([true]);
    g.recordFailure();
    await settle();
    expect(seen.published).toEqual([true, false]);
  });

  it('refuses a threshold that is not a positive integer', () => {
    expect(() => gauge(0, recorder())).toThrow(RangeError);
    expect(() => gauge(1.5, recorder())).toThrow(RangeError);
  });
});

describe('HashSourceGauge on disk', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gauge-retry-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('a write that fails once, then succeeds, ends with 0 on disk', async () => {
    const path = join(dir, 'safety.prom');
    let failNext = false;
    const g = new HashSourceGauge({
      failuresBeforeDown: 1,
      publish: async (up) => {
        if (failNext) {
          failNext = false;
          throw new Error('disk full');
        }
        await writeTextfileAtomic(path, renderHashSourceGauge(up));
      },
      onPublishError: () => undefined,
    });
    await g.start(true);
    expect(await readFile(path, 'utf8')).toContain(`${HASH_SOURCE_GAUGE} 1`);
    failNext = true;
    g.recordFailure();
    await settle();
    expect(await readFile(path, 'utf8')).toContain(`${HASH_SOURCE_GAUGE} 1`);
    g.recordFailure();
    await waitForValue(path, 0);
    expect(await readFile(path, 'utf8')).toContain(`${HASH_SOURCE_GAUGE} 0`);
  });
});

describe('renderHashSourceGauge', () => {
  it('names one gauge with 1 or 0 and nothing else', () => {
    expect(renderHashSourceGauge(true)).toBe(
      `# HELP ${HASH_SOURCE_GAUGE} 1 while the hash source answers lookups, 0 after consecutive failures.\n` +
        `# TYPE ${HASH_SOURCE_GAUGE} gauge\n` +
        `${HASH_SOURCE_GAUGE} 1\n`
    );
    expect(renderHashSourceGauge(false)).toContain(`\n${HASH_SOURCE_GAUGE} 0\n`);
  });
});

describe('writeTextfileAtomic', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gauge-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('replaces the file and leaves no temporary file behind', async () => {
    const path = join(dir, 'safety.prom');
    await writeFile(path, 'old\n');
    await writeTextfileAtomic(path, 'new\n');
    expect(await readFile(path, 'utf8')).toBe('new\n');
    expect(await readdir(dir)).toEqual(['safety.prom']);
  });

  it('throws, and leaves the old file, when the directory is missing', async () => {
    const path = join(dir, 'absent', 'safety.prom');
    await expect(writeTextfileAtomic(path, 'x')).rejects.toThrow();
  });
});

describe('readStartingState', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gauge-start-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('starts up when there is no file, since nothing has failed yet', async () => {
    expect(await readStartingState(join(dir, 'absent.prom'))).toBe(true);
  });

  it('starts down when the file left by the last run says the source was down', async () => {
    const path = join(dir, 'safety.prom');
    await writeFile(path, renderHashSourceGauge(false));
    expect(await readStartingState(path)).toBe(false);
  });

  it('starts up when the file left by the last run says the source was up', async () => {
    const path = join(dir, 'safety.prom');
    await writeFile(path, renderHashSourceGauge(true));
    expect(await readStartingState(path)).toBe(true);
  });

  it('refuses to start when the file exists but cannot be read, rather than guess up', async () => {
    // A directory at the path is present but not readable as a file.
    await expect(readStartingState(dir)).rejects.toThrow('cannot be read');
  });
});

/** Polls until the file holds the value, since a file write takes more than a few ticks. */
async function waitForValue(path: string, value: 0 | 1): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if ((await readFile(path, 'utf8')).includes(`${HASH_SOURCE_GAUGE} ${String(value)}`)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

/** Lets queued writes run, since publishing is asynchronous. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}
