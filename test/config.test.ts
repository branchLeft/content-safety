import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseConfig } from '../src/config.js';
import { MAX_NEGATIVE_TTL_MS } from '../src/verdict-cache.js';

const PIN = 'a'.repeat(64);
const NEXT_PIN = 'b'.repeat(64);

function valid(): Record<string, unknown> {
  return {
    arachnid: { baseUrl: 'https://hash-source.example.invalid', usernameFile: 'USERNAME_FILE_PATH', passwordFile: 'PASSWORD_FILE_PATH' },
    channel: { signingKeyFile: 'SIGNING_KEY_FILE_PATH' },
    cache: { negativeTtlMs: 3_600_000 },
    audit: { file: 'AUDIT_FILE_PATH', lookups: { file: 'LOOKUPS_FILE_PATH', maxBytes: 1_048_576, maxFiles: 5 } },
    hosts: [
      {
        id: 'HOST_ONE',
        kind: 'demo',
        safety: { near: true, exact: true },
        endpoint: 'https://host-one.example.invalid',
        pin: PIN,
        maxHashesPerMinute: 600,
        maxHashesPerDay: 10_000,
      },
    ],
  };
}

function withChange(change: (config: Record<string, any>) => void): Record<string, unknown> {
  const config = valid();
  change(config);
  return config;
}

function refusal(config: unknown): string {
  try {
    parseConfig(config);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error('expected a refusal');
}

describe('parseConfig', () => {
  it('reads a complete configuration and fills only budgets', () => {
    const config = parseConfig(valid());

    expect(config.arachnid.usernameFile).toBe('USERNAME_FILE_PATH');
    expect(config.arachnid.passwordFile).toBe('PASSWORD_FILE_PATH');
    expect(config.channel.signingKeyFile).toBe('SIGNING_KEY_FILE_PATH');
    expect(config.arachnid.timeoutMs).toBe(5000);
    expect(config.channel.pollTimeoutMs).toBeGreaterThan(30_000);
    expect(config.hosts).toEqual([
      {
        id: 'HOST_ONE',
        kind: 'demo',
        safety: { near: true, exact: true },
        endpoint: 'https://host-one.example.invalid',
        pins: { state: 'pinned', accepted: [PIN] },
        limit: { maxHashesPerMinute: 600, maxHashesPerDay: 10_000 },
      },
    ]);
  });

  it('loads a demo entry that sets both hash limits, and a tenant entry that sets neither', () => {
    const config = parseConfig(
      withChange((c) => {
        c.hosts.push({
          id: 'HOST_TWO',
          kind: 'tenant',
          safety: { near: true, exact: true },
          endpoint: 'https://host-two.example.invalid',
          pin: PIN,
        });
      })
    );

    expect(config.hosts[0]?.limit).toEqual({ maxHashesPerMinute: 600, maxHashesPerDay: 10_000 });
    expect(config.hosts[1]?.limit).toBeUndefined();
  });

  it('accepts a per-day limit equal to the per-minute limit', () => {
    const config = parseConfig(
      withChange((c) => {
        c.hosts[0].maxHashesPerMinute = 500;
        c.hosts[0].maxHashesPerDay = 500;
      })
    );

    expect(config.hosts[0]?.limit).toEqual({ maxHashesPerMinute: 500, maxHashesPerDay: 500 });
  });

  it('refuses a host that sets only one of its two hash limits, and names the host', () => {
    for (const key of ['maxHashesPerMinute', 'maxHashesPerDay']) {
      const message = refusal(withChange((c) => delete c.hosts[0][key]));
      expect(message).toContain('HOST_ONE');
      expect(message).toContain('both');
    }
  });

  it('refuses a hash limit that is not a whole number of 1 or more, and names the host and the key', () => {
    for (const bad of [0, -1, 1.5, 1e300, '600', null, true]) {
      const minute = refusal(withChange((c) => (c.hosts[0].maxHashesPerMinute = bad)));
      expect(minute).toContain('HOST_ONE');
      expect(minute).toContain('maxHashesPerMinute');
      const day = refusal(withChange((c) => (c.hosts[0].maxHashesPerDay = bad)));
      expect(day).toContain('HOST_ONE');
      expect(day).toContain('maxHashesPerDay');
    }
  });

  it('refuses a per-day limit below the per-minute limit, and names the host', () => {
    const message = refusal(
      withChange((c) => {
        c.hosts[0].maxHashesPerMinute = 600;
        c.hosts[0].maxHashesPerDay = 599;
      })
    );

    expect(message).toContain('HOST_ONE');
    expect(message).toContain('maxHashesPerDay');
  });

  it('refuses a demo entry that sets neither hash limit, and names the host', () => {
    const message = refusal(
      withChange((c) => {
        delete c.hosts[0].maxHashesPerMinute;
        delete c.hosts[0].maxHashesPerDay;
      })
    );

    expect(message).toContain('HOST_ONE');
    expect(message).toContain('demo');
  });

  it('keeps the optional bounds it is given', () => {
    const config = parseConfig(
      withChange((c) => {
        c.arachnid.maxBatchSize = 10;
        c.cache.maxEntries = 5;
        c.channel.minPollGapMs = 0;
      })
    );

    expect(config.arachnid.maxBatchSize).toBe(10);
    expect(config.cache.maxEntries).toBe(5);
    expect(config.channel.minPollGapMs).toBe(0);
  });

  it('names no default for a file, a host or an address', () => {
    for (const missing of [
      (c: Record<string, any>) => delete c.arachnid.usernameFile,
      (c: Record<string, any>) => delete c.arachnid.passwordFile,
      (c: Record<string, any>) => delete c.arachnid.baseUrl,
      (c: Record<string, any>) => delete c.channel.signingKeyFile,
      (c: Record<string, any>) => delete c.audit.file,
      (c: Record<string, any>) => delete c.cache.negativeTtlMs,
      (c: Record<string, any>) => delete c.hosts,
    ]) {
      expect(() => parseConfig(withChange(missing))).toThrow(ConfigError);
    }
    expect(refusal(withChange((c) => delete c.arachnid.usernameFile))).toContain('arachnid.usernameFile');
    expect(refusal(withChange((c) => delete c.arachnid.passwordFile))).toContain('arachnid.passwordFile');
  });

  it('refuses one file named for both halves of the pair, and the retired single-value setting', () => {
    expect(refusal(withChange((c) => (c.arachnid.passwordFile = c.arachnid.usernameFile)))).toContain('different files');
    expect(refusal(withChange((c) => (c.arachnid.credentialFile = 'ANY_PATH')))).toContain('arachnid has an unknown key');
  });

  it('refuses an unknown key anywhere, so a misspelt safety setting is not ignored', () => {
    const message = refusal(withChange((c) => (c.extra = 1)));
    expect(message).toContain('config has an unknown key');
    // The key itself is not echoed: a misplaced secret could be one.
    expect(message).not.toContain('extra');
    expect(refusal(withChange((c) => (c.hosts[0].extra = 1)))).toContain('hosts[0]');
    expect(refusal(withChange((c) => (c.arachnid.credential = 'x')))).toContain('arachnid');
  });

  it('accepts plain http for the hash source on loopback only, and https everywhere else', () => {
    const loopback = parseConfig(
      withChange((c) => {
        c.arachnid.baseUrl = 'http://localhost:9000';
      })
    );
    expect(loopback.arachnid.baseUrl).toBe('http://localhost:9000');

    // A host is always pinned, so plain http is refused even on loopback.
    expect(refusal(withChange((c) => (c.hosts[0].endpoint = 'http://127.0.0.1:8080')))).toContain('https');
    expect(refusal(withChange((c) => (c.hosts[0].endpoint = 'http://10.0.0.5:8080')))).toContain('https');
    expect(refusal(withChange((c) => (c.arachnid.baseUrl = 'http://hash-source.example.invalid')))).toContain('https');
    expect(refusal(withChange((c) => (c.hosts[0].endpoint = 'ftp://host.example.invalid')))).toContain('https');
  });

  it('refuses a URL with credentials, a query, a fragment or a path', () => {
    for (const endpoint of [
      'https://user:pass@host.example.invalid',
      'https://host.example.invalid/?a=1',
      'https://host.example.invalid/#x',
      'https://host.example.invalid/some/path',
      'not a url',
      42,
    ]) {
      expect(() => parseConfig(withChange((c) => (c.hosts[0].endpoint = endpoint)))).toThrow(ConfigError);
    }
  });

  it('refuses a negative lifetime past the cache ceiling and budgets that make no sense', () => {
    expect(() => parseConfig(withChange((c) => (c.cache.negativeTtlMs = MAX_NEGATIVE_TTL_MS + 1)))).toThrow(
      ConfigError
    );
    expect(() => parseConfig(withChange((c) => (c.arachnid.timeoutMs = 0)))).toThrow(ConfigError);
    expect(() => parseConfig(withChange((c) => (c.channel.minPollGapMs = -1)))).toThrow(ConfigError);
    expect(() => parseConfig(withChange((c) => (c.arachnid.maxBatchSize = 1.5)))).toThrow(ConfigError);
    expect(() =>
      parseConfig(
        withChange((c) => {
          c.channel.backoffBaseMs = 100;
          c.channel.backoffMaxMs = 10;
        })
      )
    ).toThrow(ConfigError);
  });

  it('reads each entry\'s pin and optional next_pin, and marks an entry with no usable pin as refused', () => {
    const withNext = parseConfig(withChange((c) => (c.hosts[0].next_pin = NEXT_PIN)));
    expect(withNext.hosts[0]?.pins).toEqual({ state: 'pinned', accepted: [PIN, NEXT_PIN] });

    const missing = parseConfig(withChange((c) => delete c.hosts[0].pin));
    expect(missing.hosts[0]?.pins).toEqual({ state: 'refused', reason: 'pin-missing' });

    for (const bad of ['A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64), 42, null]) {
      const malformed = parseConfig(withChange((c) => (c.hosts[0].pin = bad)));
      expect(malformed.hosts[0]?.pins).toEqual({ state: 'refused', reason: 'pin-malformed' });
    }
    const badNext = parseConfig(withChange((c) => (c.hosts[0].next_pin = 'not-a-pin')));
    expect(badNext.hosts[0]?.pins).toEqual({ state: 'refused', reason: 'pin-malformed' });

    expect(refusal(withChange((c) => (c.hosts[0].pin_extra = 1)))).toContain('hosts[0]');
  });

  it('refuses malformed hosts: none, repeated ids, a bad id or kind, or a safety axis that is not boolean', () => {
    expect(() => parseConfig(withChange((c) => (c.hosts = [])))).toThrow(ConfigError);
    expect(() => parseConfig(withChange((c) => c.hosts.push({ ...c.hosts[0] })))).toThrow(/repeats/);
    expect(() => parseConfig(withChange((c) => (c.hosts[0].id = 'has space')))).toThrow(ConfigError);
    expect(() => parseConfig(withChange((c) => (c.hosts[0].kind = 'staging')))).toThrow(ConfigError);
    expect(() => parseConfig(withChange((c) => (c.hosts[0].safety = { near: 'yes', exact: true })))).toThrow(
      ConfigError
    );
    expect(() => parseConfig(withChange((c) => (c.hosts[0] = 'HOST_ONE')))).toThrow(ConfigError);
    expect(() => parseConfig('config')).toThrow(ConfigError);
  });
});

describe('loadConfig', () => {
  it('reads a file, and refuses one that is missing or not JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'content-safety-config-'));
    try {
      const good = join(dir, 'good.json');
      const bad = join(dir, 'bad.json');
      await writeFile(good, JSON.stringify(valid()));
      await writeFile(bad, '{ not json');

      expect((await loadConfig(good)).hosts).toHaveLength(1);
      await expect(loadConfig(bad)).rejects.toThrow('not valid JSON');
      await expect(loadConfig(join(dir, 'absent.json'))).rejects.toThrow('cannot be read');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('parseConfig hashSourceGauge', () => {
  it('is absent unless it is named, so no gauge is written by default', () => {
    expect(parseConfig(valid()).hashSourceGauge).toBeUndefined();
  });

  it('reads the textfile and defaults the failure run', () => {
    const config = parseConfig({ ...valid(), hashSourceGauge: { textfile: 'GAUGE_FILE_PATH.prom' } });
    expect(config.hashSourceGauge).toEqual({ textfile: 'GAUGE_FILE_PATH.prom', failuresBeforeDown: 3 });
  });

  it('keeps a failure run it is given, and refuses a run that is not a positive integer', () => {
    const config = parseConfig({ ...valid(), hashSourceGauge: { textfile: 'GAUGE_FILE_PATH.prom', failuresBeforeDown: 5 } });
    expect(config.hashSourceGauge?.failuresBeforeDown).toBe(5);
    for (const bad of [0, 1.5, '3']) {
      expect(() =>
        parseConfig({ ...valid(), hashSourceGauge: { textfile: 'GAUGE_FILE_PATH.prom', failuresBeforeDown: bad } })
      ).toThrow(ConfigError);
    }
  });

  it('refuses a textfile that is not .prom, and an unknown key inside the block', () => {
    expect(() => parseConfig({ ...valid(), hashSourceGauge: { textfile: 'GAUGE_FILE_PATH' } })).toThrow(ConfigError);
    expect(() =>
      parseConfig({ ...valid(), hashSourceGauge: { textfile: 'GAUGE_FILE_PATH.prom', upload: true } })
    ).toThrow(ConfigError);
  });
});

describe('local mode', () => {
  function localConfig(change?: (config: Record<string, any>) => void): Record<string, unknown> {
    const config = valid();
    delete config.hosts;
    config.localAnswer = { socketPath: '/run/safety/answer.sock', kind: 'tenant', safety: { near: true, exact: true } };
    change?.(config);
    return config;
  }

  it('accepts a host list that is absent or empty, and dials nothing', () => {
    expect(parseConfig(localConfig()).hosts).toEqual([]);
    expect(parseConfig(localConfig((c) => (c.hosts = []))).hosts).toEqual([]);
  });

  it('refuses a local configuration that names a host', () => {
    expect(refusal(localConfig((c) => (c.hosts = valid().hosts)))).toContain('local mode');
  });

  it('keeps the refusal of an empty host list outside local mode', () => {
    expect(refusal(withChange((c) => (c.hosts = [])))).toContain('hosts must be a non-empty array');
  });

  it('requires the ordinary-lookups file in local mode', () => {
    expect(refusal(localConfig((c) => delete c.audit.lookups))).toContain('audit.lookups is required in local mode');
  });

  it('checks the ordinary-lookups file and its bounds wherever it is given', () => {
    expect(refusal(localConfig((c) => (c.audit.lookups.maxFiles = 0)))).toContain('audit.lookups.maxFiles');
    expect(refusal(localConfig((c) => (c.audit.lookups.file = c.audit.file)))).toContain('different files');
    expect(refusal(withChange((c) => (c.audit.lookups.maxFiles = 0)))).toContain('audit.lookups.maxFiles');
    expect(refusal(withChange((c) => (c.audit.lookups.file = c.audit.file)))).toContain('different files');
  });
});

describe('ordinary-lookups file outside local mode', () => {
  it('is optional: an audit section without it parses, and no lookups file is set', () => {
    const config = parseConfig(withChange((c) => delete c.audit.lookups));
    expect(config.audit).toEqual({ file: 'AUDIT_FILE_PATH' });
  });

  it('is used when it is given', () => {
    expect(parseConfig(valid()).audit.lookups?.file).toBe('LOOKUPS_FILE_PATH');
  });
});
