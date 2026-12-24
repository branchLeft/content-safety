import { mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../scripts/answer-time-probe.js';
import { startStubArachnid, type StubArachnid, type StubEntry } from './helpers/stub-arachnid.js';
import { SENTINEL_AUTHORIZATION, SENTINEL_PASSWORD, SENTINEL_USERNAME } from './helpers/rig.js';

const FINGERPRINT = 'A'.repeat(43) + '=';

interface Captured {
  readonly out: string[];
  readonly err: string[];
}

let dir: string;
let stub: StubArachnid;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'answer-time-probe-'));
  stub = await startStubArachnid(new Map());
});

afterEach(async () => {
  await stub.close();
  await rm(dir, { recursive: true, force: true });
});

const PIN = 'a'.repeat(64);

/** Writes a service-shaped configuration whose hash source is the loopback stub. */
async function writeConfig(timeoutMs: number, username = SENTINEL_USERNAME, password = SENTINEL_PASSWORD) {
  const usernameFile = join(dir, 'username');
  const passwordFile = join(dir, 'password');
  const keyFile = join(dir, 'signing-key');
  await writeFile(usernameFile, `${username}\n`, { mode: 0o600 });
  await writeFile(passwordFile, `${password}\n`, { mode: 0o600 });
  await writeFile(keyFile, 'AAAA\n', { mode: 0o600 });
  await chmod(usernameFile, 0o600);
  await chmod(passwordFile, 0o600);
  await chmod(keyFile, 0o600);
  const configPath = join(dir, 'config.json');
  await writeFile(
    configPath,
    JSON.stringify({
      arachnid: { baseUrl: stub.baseUrl, usernameFile, passwordFile, timeoutMs },
      channel: { signingKeyFile: keyFile },
      cache: { negativeTtlMs: 60_000 },
      audit: { file: join(dir, 'audit.jsonl'), lookups: { file: join(dir, 'lookups.jsonl'), maxBytes: 1_048_576, maxFiles: 2 } },
      hosts: [
        {
          id: 'HOST_A',
          kind: 'demo',
          safety: { near: true, exact: true },
          endpoint: 'https://host-a.example.invalid',
          pin: PIN,
          maxHashesPerMinute: 600,
          maxHashesPerDay: 10_000,
        },
      ],
    })
  );
  return configPath;
}

async function ask(configPath: string, outPath: string): Promise<{ code: number; io: Captured }> {
  const io: Captured = { out: [], err: [] };
  const code = await runCli(['ask', '--config', configPath, '--out', outPath], {}, {
    out: (line) => io.out.push(line),
    err: (line) => io.err.push(line),
  });
  return { code, io };
}

async function linesOf(path: string): Promise<string[]> {
  return (await readFile(path, 'utf8')).split('\n').filter((line) => line !== '');
}

const LINE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z (match|no-match|error|timeout) \d+$/;

describe('answer-time probe: one question', () => {
  it('records a match when Arachnid lists the fingerprint', async () => {
    const listed: Map<string, StubEntry> = new Map([[FINGERPRINT, { classification: 'csam', match_type: 'exact' }]]);
    stub.listed = listed;
    const out = join(dir, 'times.log');
    const { code } = await ask(await writeConfig(2000), out);
    expect(code).toBe(0);
    const lines = await linesOf(out);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(LINE);
    expect(lines[0]).toContain(' match ');
  });

  it('records a no-match when Arachnid lists nothing', async () => {
    const out = join(dir, 'times.log');
    const { code } = await ask(await writeConfig(2000), out);
    expect(code).toBe(0);
    expect((await linesOf(out))[0]).toMatch(/ no-match \d+$/);
  });

  it('records an error, does not crash, and exits 0 when Arachnid answers 503', async () => {
    stub.mode = 'server-error';
    const out = join(dir, 'times.log');
    const { code } = await ask(await writeConfig(2000), out);
    expect(code).toBe(0);
    expect((await linesOf(out))[0]).toMatch(/ error \d+$/);
  });

  it('records a timeout when Arachnid is slower than the limit, and stops at the limit', async () => {
    stub.mode = 'never-answer';
    const out = join(dir, 'times.log');
    const started = Date.now();
    const { code } = await ask(await writeConfig(200), out);
    const elapsed = Date.now() - started;
    expect(code).toBe(0);
    expect((await linesOf(out))[0]).toMatch(/ timeout \d+$/);
    expect(elapsed).toBeLessThan(4000);
  });

  it('sends the same Basic header and hash-only body the service client sends', async () => {
    const out = join(dir, 'times.log');
    await ask(await writeConfig(2000), out);
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]?.authorization).toBe(SENTINEL_AUTHORIZATION);
    expect(stub.requests[0]?.path).toBe('/v1/pdq');
    expect(JSON.parse(stub.requests[0]?.body ?? '{}')).toEqual({ hashes: [FINGERPRINT] });
  });

  it('never prints or writes the credential', async () => {
    const out = join(dir, 'times.log');
    const { io } = await ask(await writeConfig(2000), out);
    const everything = [...io.out, ...io.err, await readFile(out, 'utf8')].join('\n');
    expect(everything).not.toContain(SENTINEL_USERNAME);
    expect(everything).not.toContain(SENTINEL_PASSWORD);
    expect(everything).not.toContain(Buffer.from(SENTINEL_AUTHORIZATION.slice(6), 'base64').toString('utf8'));
  });

  it('refuses to start with exit 1 and appends nothing when the password file is open to others', async () => {
    const configPath = await writeConfig(2000);
    await chmod(join(dir, 'password'), 0o644);
    const out = join(dir, 'times.log');
    const { code, io } = await ask(configPath, out);
    expect(code).toBe(1);
    expect(io.err.join('\n')).toContain('readable by group or others');
    expect(stub.requests).toHaveLength(0);
    await expect(readFile(out, 'utf8')).rejects.toThrow();
  });

  it('does nothing on import: no request is made and no file is written', async () => {
    vi.resetModules();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await import('../scripts/answer-time-probe.js');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('answer-time probe: summary', () => {
  it('prints count, failures, median, 95th percentile and worst for a known file', async () => {
    // Ten runs of 1..10 ms; the 3 ms and 9 ms runs failed.
    const rows = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((ms) => {
      const outcome = ms === 3 || ms === 9 ? 'error' : 'match';
      return `2026-12-23T10:00:0${ms === 10 ? '0' : String(ms)}.000Z ${outcome} ${String(ms)}`;
    });
    const file = join(dir, 'known.log');
    await writeFile(file, `${rows.join('\n')}\n`);
    const io: Captured = { out: [], err: [] };
    const code = await runCli(['summary', file], {}, { out: (l) => io.out.push(l), err: (l) => io.err.push(l) });
    expect(code).toBe(0);
    expect(io.out).toEqual(['count 10', 'failures 2', 'median 5.5', 'p95 10', 'worst 10']);
  });

  it('takes the middle value as the median for an odd count and nearest-rank for p95', async () => {
    const file = join(dir, 'odd.log');
    await writeFile(
      file,
      ['2026-12-23T10:00:00.000Z match 5', '2026-12-23T10:00:01.000Z no-match 1', '2026-12-23T10:00:02.000Z timeout 3', ''].join('\n')
    );
    const io: Captured = { out: [], err: [] };
    await runCli(['summary', file], {}, { out: (l) => io.out.push(l), err: (l) => io.err.push(l) });
    expect(io.out).toEqual(['count 3', 'failures 1', 'median 3', 'p95 5', 'worst 5']);
  });

  it('names the line number of a malformed line and exits 1, without quoting its content', async () => {
    const file = join(dir, 'bad.log');
    await writeFile(file, '2026-12-23T10:00:00.000Z match 5\nTHIS-IS-NOT-A-RECORD\n');
    const io: Captured = { out: [], err: [] };
    const code = await runCli(['summary', file], {}, { out: (l) => io.out.push(l), err: (l) => io.err.push(l) });
    expect(code).toBe(1);
    expect(io.err.join('\n')).toContain('line 2');
    expect(io.err.join('\n')).not.toContain('THIS-IS-NOT-A-RECORD');
  });
});
