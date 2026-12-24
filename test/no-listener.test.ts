import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

// A listener, or any import that could make one, by quoted specifier in any
// of the forms a module can take it: with or without the `node:` prefix.
const LISTENER =
  /\bcreateServer\b|\.listen\(|(?:\bfrom|\bimport\s*\(|\brequire\s*\()\s*['"`](?:node:)?(?:http|https|http2|net|dgram|tls|cluster)['"`]/;

/**
 * The only network imports a file in `src` may carry. They are the two client
 * forms the dialler needs to verify a host's TLS identity before it sends a
 * request: `request` from node:https and `connect` from node:tls. Each is
 * matched by its exact line, in the one file that dials a host, and only once.
 * Anything else from those modules (createServer, createSecureContext, a
 * namespace import) stays flagged, and createServer and .listen( stay banned
 * in every file.
 */
const ALLOWED_CLIENT_IMPORTS: Readonly<Record<string, readonly string[]>> = {
  'pinned-fetch.ts': [
    "import { request as httpsRequest } from 'node:https';",
    "import { connect, type TLSSocket } from 'node:tls';",
  ],
};

/** The text with each allowed client line removed. A line that is missing, or present more than once, is not removed. */
function withoutAllowedImports(name: string, text: string): string {
  let rest = text;
  for (const line of ALLOWED_CLIENT_IMPORTS[name] ?? []) {
    if (rest.split(line).length !== 2) continue;
    rest = rest.replace(line, '');
  }
  return rest;
}

/**
 * The one file in `src` that listens: the local answer socket, which the storage gateway asks on the
 * same server. It may import the net module and nothing else that listens or dials over TLS or HTTP.
 */
const LISTENING_FILE = 'local-answer.ts';
const SERVER_CALL = /\bcreateServer\b|\.listen\(/;
const OTHER_NETWORK_IMPORT =
  /(?:\bfrom|\bimport\s*\(|\brequire\s*\()\s*['"`](?:node:)?(?:http|https|http2|tls|dgram|cluster)['"`]/;

/** Whether a file in `src` would listen, or import a network module beyond its allowed client lines. */
function listens(name: string, text: string): boolean {
  const rest = withoutAllowedImports(name, text);
  if (name === LISTENING_FILE) return OTHER_NETWORK_IMPORT.test(rest);
  return LISTENER.test(rest);
}

describe('the listener pattern', () => {
  it('matches every form of taking a network module, and none of the look-alikes', () => {
    for (const sample of [
      "import http from 'http';",
      "import { createServer } from 'node:http';",
      "import tls from \"tls\";",
      "const net = require('net');",
      'const dgram = await import("node:dgram");',
      'server.listen(8080);',
    ]) {
      expect(LISTENER.test(sample), sample).toBe(true);
    }
    for (const sample of [
      "import { x } from './http-thing.js';",
      "import { readFile } from 'node:fs/promises';",
      "const word = 'net';",
      'Nothing here listens.',
    ]) {
      expect(LISTENER.test(sample), sample).toBe(false);
    }
  });
});

describe('the narrowed exemption for the dialler', () => {
  const PINNED = 'pinned-fetch.ts';
  const [HTTPS_CLIENT, TLS_CLIENT] = ALLOWED_CLIENT_IMPORTS[PINNED] ?? [];

  it('allows the two client import lines, and only in the dialler', () => {
    expect(listens(PINNED, `${HTTPS_CLIENT ?? ''}\n${TLS_CLIENT ?? ''}\n`)).toBe(false);
    expect(listens('host-channel.ts', `${HTTPS_CLIENT ?? ''}\n`)).toBe(true);
    expect(listens('host-channel.ts', `${TLS_CLIENT ?? ''}\n`)).toBe(true);
  });

  it('refuses every other form from those modules, even in the dialler', () => {
    for (const sample of [
      "import { createServer } from 'node:https';",
      "import { request, createServer } from 'node:https';",
      "import { createSecureContext, connect } from 'node:tls';",
      "import * as tls from 'node:tls';",
      "import * as https from 'node:https';",
      "import { request as httpsRequest } from \"node:https\";",
      "import { connect, type TLSSocket } from 'node:tls';\nimport { connect, type TLSSocket } from 'node:tls';",
      "import { createServer as x } from 'node:http';",
      "const tls = require('node:tls');",
      'server.listen(8080);',
      'const server = createServer();',
    ]) {
      expect(listens(PINNED, `${sample}\n`), sample).toBe(true);
    }
  });

  it('keeps createServer and .listen( banned even beside the allowed lines', () => {
    expect(listens(PINNED, `${HTTPS_CLIENT ?? ''}\nconst s = createServer();\n`)).toBe(true);
    expect(listens(PINNED, `${TLS_CLIENT ?? ''}\nsocket.listen(0);\n`)).toBe(true);
  });
});

describe('the service listens in one place only', () => {
  it('has no code path that listens for a connection except the local answer socket', async () => {
    const files = (await readdir(SRC)).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(10);

    const offenders: string[] = [];
    const servers: string[] = [];
    for (const name of files) {
      const text = await readFile(join(SRC, name), 'utf8');
      if (listens(name, text)) offenders.push(name);
      if (SERVER_CALL.test(text)) servers.push(name);
    }

    expect(offenders).toEqual([]);
    expect(servers).toEqual([LISTENING_FILE]);
  });

  it('reads the hash source credential from a file, never the environment', async () => {
    const files = (await readdir(SRC)).filter((name) => name.endsWith('.ts'));
    const offenders: string[] = [];
    for (const name of files) {
      // `main.ts` reads the name of its configuration file from the environment, which is not a secret.
      if (name === 'main.ts' || name === 'bin.ts') continue;
      if (/process\.env/.test(await readFile(join(SRC, name), 'utf8'))) offenders.push(name);
    }

    expect(offenders).toEqual([]);
  });
});
