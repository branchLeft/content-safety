import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isOrdinaryLookup, RoutedAuditSink } from '../src/audit.js';
import type { AuditRecord } from '../src/contract.js';
import { openRotatingAuditFile } from '../src/audit-rotating.js';

let dir: string | undefined;

afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

function record(action: AuditRecord['decision']['action'], classification: AuditRecord['classification'], matchType: AuditRecord['matchType']): AuditRecord {
  const decision = action === 'allow' ? { action } : action === 'hold' ? { action, reason: 'unavailable' as const } : { action: 'refuse' as const, tier: 'refuse' as never, irreversible: false, control: 'x', steps: [] };
  return { at: 'T', estate: 'tenant', hash: 'a'.repeat(64) as AuditRecord['hash'], classification, matchType, source: 's', decision } as AuditRecord;
}

describe('bounded ordinary-lookups file', () => {
  it('keeps the live file and maxFiles old ones, and deletes the oldest', async () => {
    dir = await mkdtemp(join(tmpdir(), 'audit-rot-'));
    const path = join(dir, 'lookups.jsonl');
    const file = await openRotatingAuditFile(path, { maxBytes: 100, maxFiles: 2 });
    for (let i = 0; i < 10; i += 1) await file.write(`${String(i).padStart(29, '0')}\n`);
    await file.close();
    expect((await readdir(dir)).sort()).toEqual(['lookups.jsonl', 'lookups.jsonl.1', 'lookups.jsonl.2']);
    expect((await readFile(path, 'utf8')).length).toBeLessThanOrEqual(100);
  });

  it('routes only a clean allow with no match to the bounded file', () => {
    expect(isOrdinaryLookup(record('allow', 'no-known-match', null))).toBe(true);
    expect(isOrdinaryLookup(record('allow', 'test', null))).toBe(false);
    expect(isOrdinaryLookup(record('allow', 'no-known-match', 'near'))).toBe(false);
    expect(isOrdinaryLookup(record('hold', 'unavailable', null))).toBe(false);
  });

  it('sends matches and holds to the other writer', async () => {
    const lookups: string[] = [];
    const matches: string[] = [];
    const sink = new RoutedAuditSink(
      async (line) => { lookups.push(line); },
      async (line) => { matches.push(line); }
    );
    await sink.record(record('allow', 'no-known-match', null));
    await sink.record(record('hold', 'unavailable', null));
    expect(lookups).toHaveLength(1);
    expect(matches).toHaveLength(1);
  });
});
