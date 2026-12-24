import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuditRecord, AuditSink, PdqHash, PdqLookup, LookupResult } from '../src/contract.js';
import { ConfigError, parseConfig } from '../src/config.js';
import { PdqKnownMaterialCheck } from '../src/pdq-known-material-check.js';
import { EstatePolicy } from '../src/policy.js';
import { LocalAnswerError, startLocalAnswer, type LocalAnswerListener } from '../src/local-answer.js';
import { MAX_FRAMES, parseLocalQuestion } from '../src/local-answer-wire.js';
import { SafetyService } from '../src/safety-service.js';
import { InMemoryVerdictCache } from '../src/verdict-cache.js';
import { DEMO, hashOf } from './helpers/fixtures.js';

/** A hash source the test controls: it answers from a map, fails, or never answers. */
class FakeSource implements PdqLookup {
  mode: 'answer' | 'fail' | 'hang' = 'answer';
  readonly listed = new Map<PdqHash, LookupResult>();
  calls = 0;
  lookup(hashes: readonly PdqHash[], signal: AbortSignal): Promise<ReadonlyMap<PdqHash, LookupResult>> {
    this.calls += 1;
    if (this.mode === 'fail') return Promise.reject(new Error('source unreachable'));
    if (this.mode === 'hang') {
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    const out = new Map<PdqHash, LookupResult>();
    // A hash the source does not list is answered, as a real answer does: no-known-match.
    for (const hash of hashes) out.set(hash, this.listed.get(hash) ?? { classification: 'no-known-match' });
    return Promise.resolve(out);
  }
}

class MemoryAudit implements AuditSink {
  readonly records: AuditRecord[] = [];
  failing = false;
  record(entry: AuditRecord): Promise<void> {
    if (this.failing) return Promise.reject(new Error('audit down'));
    this.records.push(entry);
    return Promise.resolve();
  }
}

/** Frames of one picture: each `[hash, quality]` pair becomes one frame. */
function question(frames: readonly (readonly [PdqHash | string, number])[], request = 'REQ-1'): string {
  return `${JSON.stringify({ v: 1, request, frames: frames.map(([hash, quality]) => ({ hash, quality })) })}\n`;
}

/** Sends one line and reads the answer until the server closes the connection. */
function ask(path: string, payload: string, timeoutMs = 5000): Promise<{ text: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const socket = connect(path);
    let text = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('no answer within the test timeout'));
    }, timeoutMs);
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      text += chunk;
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearTimeout(timer);
      resolve({ text, ms: Date.now() - started });
    });
    socket.write(payload);
    socket.end();
  });
}

describe('the local answer', () => {
  let dir: string;
  let source: FakeSource;
  let audit: MemoryAudit;
  let logs: string[];
  let listener: LocalAnswerListener | undefined;
  let socketPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'content-safety-local-'));
    socketPath = join(dir, 'answer.sock');
    source = new FakeSource();
    audit = new MemoryAudit();
    logs = [];
  });

  afterEach(async () => {
    await listener?.stop();
    listener = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  async function start(
    options: { deadlineMs?: number; maxConcurrent?: number; timeoutMs?: number } = {}
  ): Promise<void> {
    const check = new PdqKnownMaterialCheck({
      lookup: source,
      cache: new InMemoryVerdictCache({ negativeTtlMs: 60_000 }),
      timeoutMs: options.timeoutMs ?? 2000,
      onLookupFailure: (outcome) => logs.push(`hash-lookup-failed ${outcome}`),
    });
    const service = new SafetyService({ check, policy: new EstatePolicy(), audit });
    listener = await startLocalAnswer({
      socketPath,
      service,
      context: DEMO,
      deadlineMs: options.deadlineMs ?? 1500,
      maxConcurrent: options.maxConcurrent ?? 8,
      maxQuestionBytes: 16 * 1024,
      log: (event, fields) => logs.push(`${event} ${JSON.stringify(fields)}`),
    });
  }

  it('answers clean for a picture no list holds, and echoes the request number', async () => {
    await start();
    const { text } = await ask(socketPath, question([[hashOf(7), 90]], 'REQ-CLEAN'));

    expect(JSON.parse(text)).toEqual({ v: 1, request: 'REQ-CLEAN', answer: 'clean' });
  });

  it('answers listed for an exact match, and writes only the audit record for it', async () => {
    source.listed.set(hashOf(1), { classification: 'csam', matchType: 'exact' });
    await start();
    const { text } = await ask(socketPath, question([[hashOf(1), 88]], 'REQ-LISTED'));

    expect(JSON.parse(text)).toEqual({ v: 1, request: 'REQ-LISTED', answer: 'listed' });
    expect(audit.records).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain(hashOf(1));
  });

  it('leaves the same program log for a listed picture as for a clean one', async () => {
    source.listed.set(hashOf(1), { classification: 'csam', matchType: 'exact' });
    await start();
    const beforeClean = logs.length;
    await ask(socketPath, question([[hashOf(7), 90]], 'REQ-C'));
    const cleanLines = logs.slice(beforeClean);
    const beforeListed = logs.length;
    const { text } = await ask(socketPath, question([[hashOf(1), 90]], 'REQ-L'));
    const listedLines = logs.slice(beforeListed);

    expect(JSON.parse(text).answer).toBe('listed');
    expect(listedLines).toEqual(cleanLines);
    expect(listedLines.join('\n')).not.toContain('listed');
  });

  it('writes the quality of each frame to its audit record, and the answer does not depend on it', async () => {
    await start();
    const { text } = await ask(socketPath, question([[hashOf(9), 12]], 'REQ-Q'));

    expect(JSON.parse(text)).toEqual({ v: 1, request: 'REQ-Q', answer: 'clean' });
    expect(audit.records.map((record) => record.quality)).toEqual([12]);
  });

  it('counts questions, and those with a frame below 50, without any picture in the count', async () => {
    await start();
    await ask(socketPath, question([[hashOf(10), 40]], 'REQ-1'));
    await ask(socketPath, question([[hashOf(11), 50]], 'REQ-2'));
    await ask(socketPath, question([[hashOf(12), 90], [hashOf(13), 10]], 'REQ-3'));

    expect(listener?.counts()).toEqual({ questions: 3, belowFifty: 2 });
    await listener?.stop();
    listener = undefined;
    expect(logs).toContain('local-answer-stopped {"questions":3,"belowFifty":2}');
  });

  it('answers cannot-answer, with the reason, when the source is down, and in time', async () => {
    source.mode = 'fail';
    await start();
    const { text, ms } = await ask(socketPath, question([[hashOf(2), 90]], 'REQ-DOWN'));

    expect(JSON.parse(text)).toEqual({ v: 1, request: 'REQ-DOWN', answer: 'cannot-answer', reason: 'unavailable' });
    expect(ms).toBeLessThan(1500);
    // The failed lookup moves the same signal the gauge reads, through the shared check.
    expect(logs).toContain('hash-lookup-failed lookup-error');
  });

  it('answers cannot-answer at the deadline when the source never answers', async () => {
    source.mode = 'hang';
    await start({ deadlineMs: 300, timeoutMs: 5000 });
    const { text, ms } = await ask(socketPath, question([[hashOf(3), 90]], 'REQ-HANG'));

    expect(JSON.parse(text)).toEqual({ v: 1, request: 'REQ-HANG', answer: 'cannot-answer', reason: 'deadline' });
    expect(ms).toBeGreaterThanOrEqual(250);
    expect(ms).toBeLessThan(1000);
  });

  it('answers cannot-answer, not clean, when the audit write fails for an allow', async () => {
    audit.failing = true;
    await start();
    const { text } = await ask(socketPath, question([[hashOf(4), 90]], 'REQ-AUDIT'));

    expect(JSON.parse(text)).toEqual({ v: 1, request: 'REQ-AUDIT', answer: 'cannot-answer', reason: 'audit-unavailable' });
  });

  it('refuses an oversized question without asking the source, and says so', async () => {
    await start();
    const frames = Array.from({ length: MAX_FRAMES }, (_, i) => [hashOf(i + 10), 50] as const);
    const padded = `${JSON.stringify({ v: 1, request: 'REQ-BIG', frames: frames.map(([hash, quality]) => ({ hash, quality })), pad: 'x'.repeat(20_000) })}\n`;
    const { text } = await ask(socketPath, padded);

    expect(JSON.parse(text)).toEqual({ v: 1, answer: 'cannot-answer', reason: 'refused' });
    expect(source.calls).toBe(0);
  });

  it('refuses a question that does not read, whatever its wrong part', async () => {
    await start();
    const bad = [
      `${JSON.stringify({ v: 2, request: 'REQ-V', frames: [{ hash: hashOf(5), quality: 1 }] })}\n`,
      `${JSON.stringify({ v: 1, request: 'REQ-Q', frames: [{ hash: hashOf(5), quality: 101 }] })}\n`,
      `${JSON.stringify({ v: 1, request: 'REQ-H', frames: [{ hash: 'not-a-hash', quality: 1 }] })}\n`,
      `${JSON.stringify({ v: 1, request: 'REQ-N', frames: [] })}\n`,
      `${JSON.stringify({ v: 1, request: 'REQ-X', frames: [{ hash: hashOf(5), quality: 1, extra: true }] })}\n`,
      'not json\n',
    ];
    for (const line of bad) {
      const { text } = await ask(socketPath, line);
      expect(JSON.parse(text)).toEqual({ v: 1, answer: 'cannot-answer', reason: 'refused' });
    }
    expect(source.calls).toBe(0);
  });

  it('lets one slow client hold only its own slot, so another still gets its answer', async () => {
    await start({ deadlineMs: 1500 });
    const slow = connect(socketPath);
    slow.on('error', () => undefined);
    let slowClosed = false;
    slow.on('close', () => {
      slowClosed = true;
    });
    // The slow client sends part of a question and then nothing.
    slow.write('{"v":1,"request":"REQ-SLOW"');
    await new Promise((resolve) => setTimeout(resolve, 50));

    const fast = await ask(socketPath, question([[hashOf(6), 90]], 'REQ-FAST'));

    expect(JSON.parse(fast.text)).toEqual({ v: 1, request: 'REQ-FAST', answer: 'clean' });
    expect(fast.ms).toBeLessThan(500);
    expect(slowClosed).toBe(false);
    slow.destroy();
  });

  it('answers busy at once when the connections in hand are at the limit', async () => {
    await start({ deadlineMs: 1500, maxConcurrent: 1 });
    const holding = connect(socketPath);
    holding.on('error', () => undefined);
    holding.write('{"v":1');
    await new Promise((resolve) => setTimeout(resolve, 50));

    const { text, ms } = await ask(socketPath, question([[hashOf(8), 90]], 'REQ-BUSY'));

    expect(JSON.parse(text)).toEqual({ v: 1, answer: 'cannot-answer', reason: 'busy' });
    expect(ms).toBeLessThan(500);
    holding.destroy();
  });

  it('makes the socket file owner and group only, and removes it on stop', async () => {
    await start();
    const info = await stat(socketPath);
    expect(info.isSocket()).toBe(true);
    expect(info.mode & 0o777).toBe(0o660);

    await listener?.stop();
    listener = undefined;
    await expect(stat(socketPath)).rejects.toThrow();
  });

  it('refuses to replace a path that is not a socket', async () => {
    await writeFile(socketPath, 'not a socket');
    const check = new PdqKnownMaterialCheck({
      lookup: source,
      cache: new InMemoryVerdictCache({ negativeTtlMs: 60_000 }),
      timeoutMs: 2000,
    });
    const service = new SafetyService({ check, policy: new EstatePolicy(), audit });

    await expect(
      startLocalAnswer({
        socketPath,
        service,
        context: DEMO,
        deadlineMs: 1500,
        maxConcurrent: 8,
        maxQuestionBytes: 16 * 1024,
        log: () => undefined,
      })
    ).rejects.toBeInstanceOf(LocalAnswerError);
  });
});

describe('the question reader', () => {
  it('reads one picture of several frames, and rejects a question with no frames', () => {
    const read = parseLocalQuestion(
      JSON.stringify({ v: 1, request: 'R-1', frames: [{ hash: hashOf(1), quality: 0 }, { hash: hashOf(2), quality: 100 }] })
    );
    expect(read?.frames.map((frame) => frame.quality)).toEqual([0, 100]);
    expect(parseLocalQuestion(JSON.stringify({ v: 1, request: 'R-1', frames: [] }))).toBeUndefined();
  });
});

describe('the local answer configuration', () => {
  const base = {
    arachnid: { baseUrl: 'https://HASH_SOURCE.example', usernameFile: '/u', passwordFile: '/p', timeoutMs: 5000 },
    channel: { signingKeyFile: '/k' },
    cache: { negativeTtlMs: 60_000 },
    audit: { file: '/a', lookups: { file: '/b', maxBytes: 1_048_576, maxFiles: 2 } },
    hosts: [
      {
        id: 'HOST_A',
        kind: 'tenant',
        safety: { near: true, exact: true },
        endpoint: 'https://HOST_A.example',
        pin: '0'.repeat(64),
      },
    ],
  };

  const localBase = { ...base, hosts: [] };

  it('is off when unset, so nothing listens', () => {
    expect(parseConfig(base).localAnswer).toBeUndefined();
  });

  it('reads the socket, the estate and the bounds, with defaults', () => {
    const config = parseConfig({
      ...localBase,
      localAnswer: { socketPath: '/run/safety/answer.sock', kind: 'demo', safety: { near: true, exact: true } },
    });
    expect(config.localAnswer).toEqual({
      socketPath: '/run/safety/answer.sock',
      kind: 'demo',
      safety: { near: true, exact: true },
      deadlineMs: 1500,
      maxConcurrent: 8,
      maxQuestionBytes: 16 * 1024,
    });
  });

  it('refuses a relative path, an axis that is off, and an unknown key', () => {
    const local = { kind: 'demo', safety: { near: true, exact: true } };
    expect(() => parseConfig({ ...localBase, localAnswer: { ...local, socketPath: 'answer.sock' } })).toThrow(ConfigError);
    expect(() =>
      parseConfig({ ...localBase, localAnswer: { ...local, socketPath: '/run/a.sock', safety: { near: true, exact: false } } })
    ).toThrow(ConfigError);
    expect(() => parseConfig({ ...localBase, localAnswer: { ...local, socketPath: '/run/a.sock', port: 9 } })).toThrow(
      ConfigError
    );
  });
});
