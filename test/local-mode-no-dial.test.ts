import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config.js';
import type { FetchLike } from '../src/arachnid-client.js';
import { startService } from '../src/service-runner.js';

let dir: string | undefined;

afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('local mode', () => {
  it('starts with no host and dials none', async () => {
    dir = await mkdtemp(join(tmpdir(), 'local-mode-'));
    const user = join(dir, 'user');
    const pass = join(dir, 'pass');
    const key = join(dir, 'key');
    await writeFile(user, 'USER\n', { mode: 0o600 });
    await writeFile(pass, 'PASS\n', { mode: 0o600 });
    await writeFile(key, `${randomBytes(32).toString('base64')}\n`, { mode: 0o600 });
    await chmod(user, 0o600);
    await chmod(pass, 0o600);
    await chmod(key, 0o600);

    const config = parseConfig({
      arachnid: { baseUrl: 'https://hash-source.example.invalid', usernameFile: user, passwordFile: pass, timeoutMs: 5000 },
      channel: { signingKeyFile: key },
      cache: { negativeTtlMs: 60_000 },
      audit: {
        file: join(dir, 'matches.jsonl'),
        lookups: { file: join(dir, 'lookups.jsonl'), maxBytes: 1_048_576, maxFiles: 2 },
      },
      localAnswer: { socketPath: join(dir, 'answer.sock'), kind: 'tenant', safety: { near: true, exact: true } },
    });

    const wrapHostFetch = vi.fn((pinned: FetchLike): FetchLike => pinned);
    const running = await startService(config, { log: () => undefined, wrapHostFetch });
    try {
      expect(running.hosts).toBe(0);
      expect(wrapHostFetch).not.toHaveBeenCalled();
    } finally {
      await running.stop();
    }
  });
});
