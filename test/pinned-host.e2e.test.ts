import { afterEach, describe, expect, it } from 'vitest';
import type { HostPins } from '../src/config.js';
import { Secret } from '../src/credential.js';
import { HostChannel, type RoundOutcome } from '../src/host-channel.js';
import { RequestSigner } from '../src/request-signer.js';
import { DEMO } from './helpers/fixtures.js';
import { makeSigningKey } from './helpers/keys.js';
import { startStandInHost, type StandInHost } from './helpers/stand-in-host.js';
import { makeTlsIdentity, type TlsIdentity } from './helpers/tls.js';

/** What the stand-in presents, and what the entry under test says about its identity. */
interface Dial {
  readonly presents: TlsIdentity;
  readonly maxVersion?: 'TLSv1.2' | 'TLSv1.3';
  readonly pins: HostPins;
  /** Pins of other entries; a peer offering one of them is refused as another machine. */
  readonly foreignPins?: readonly string[];
  readonly answerStatus?: number;
}

interface Result {
  readonly outcome: RoundOutcome;
  readonly logs: string[];
  readonly host: StandInHost;
}

const stands: StandInHost[] = [];

afterEach(async () => {
  for (const host of stands.splice(0)) await host.close();
});

async function dial(dialled: Dial): Promise<Result> {
  const key = makeSigningKey();
  const host = await startStandInHost({
    publicKey: key.publicKey,
    holdMs: 10,
    tls: {
      key: dialled.presents.key,
      cert: dialled.presents.cert,
      ...(dialled.maxVersion === undefined ? {} : { maxVersion: dialled.maxVersion }),
    },
    ...(dialled.answerStatus === undefined ? {} : { answerStatus: dialled.answerStatus }),
  });
  stands.push(host);
  const logs: string[] = [];
  const channel = new HostChannel({
    host: { id: 'HOST_A', kind: 'demo', safety: DEMO.safety, endpoint: host.endpoint, pins: dialled.pins },
    assess: async (hashes) => hashes.map((hash) => ({
      hash,
      verdict: { classification: 'no-known-match', source: 'test', evidence: hash },
      decision: { action: 'allow' },
      audited: true,
    })),
    signer: new RequestSigner(new Secret(key.seedBase64)),
    log: (event, fields) => logs.push(`${event} ${JSON.stringify(fields)}`),
    foreignPins: new Set(dialled.foreignPins ?? []),
    pollTimeoutMs: 2000,
    postTimeoutMs: 2000,
    minPollGapMs: 0,
    backoffBaseMs: 10,
    backoffMaxMs: 10,
  });
  return { outcome: await channel.runOnce(), logs, host };
}

describe('a host entry whose peer is refused, dialled over a real local TLS stand-in', () => {
  const presents = makeTlsIdentity();
  const other = makeTlsIdentity();
  // Its pin is right; only its validity is wrong, so the expiry check alone must refuse it.
  const expired = makeTlsIdentity({
    notBefore: new Date(Date.now() - 2 * 86_400_000),
    notAfter: new Date(Date.now() - 86_400_000),
  });

  it.each<[string, Dial, string]>([
    ['the entry has no pin', { presents, pins: { state: 'refused', reason: 'pin-missing' } }, 'pin-missing'],
    ['the pin is not 64 lower-case hex', { presents, pins: { state: 'refused', reason: 'pin-malformed' } }, 'pin-malformed'],
    [
      'the peer offers TLS below 1.3',
      { presents, maxVersion: 'TLSv1.2', pins: { state: 'pinned', accepted: [presents.pin] } },
      'tls-below-1.3',
    ],
    ['the certificate has expired', { presents: expired, pins: { state: 'pinned', accepted: [expired.pin] } }, 'cert-expired'],
    ['the pin matches neither pin nor next_pin', { presents, pins: { state: 'pinned', accepted: [other.pin] } }, 'pin-mismatch'],
    [
      "the peer's pin is a pin of a different entry only",
      { presents, pins: { state: 'pinned', accepted: [other.pin] }, foreignPins: [presents.pin] },
      'pin-of-other-entry',
    ],
  ])('refuses when %s, by name, and sends no request', async (_label, dialled, reason) => {
    const result = await dial(dialled);

    expect(result.outcome).toBe('failed');
    expect(result.logs).toEqual([`poll-failed {"host":"HOST_A","reason":"${reason}"}`]);
    expect(result.host.requests).toHaveLength(0);
  });

  it('accepts a peer whose pin equals the entry pin, and the request reaches it signed', async () => {
    const result = await dial({ presents, pins: { state: 'pinned', accepted: [presents.pin] } });

    expect(result.outcome).toBe('empty');
    expect(result.logs).toEqual([]);
    expect(result.host.requests).toHaveLength(1);
    expect(result.host.requests[0]?.signatureVerified).toBe(true);
  });

  it('sends the Host header as the host and its port, with no port added', async () => {
    const result = await dial({ presents, pins: { state: 'pinned', accepted: [presents.pin] } });
    const port = new URL(result.host.endpoint).port;

    expect(result.host.requests[0]?.headers.host).toBe(`127.0.0.1:${port}`);
  });

  it.each([600, 999])(
    'a correctly pinned peer answering status %i fails that request, and the service keeps running',
    async (status) => {
      const result = await dial({ presents, pins: { state: 'pinned', accepted: [presents.pin] }, answerStatus: status });

      expect(result.outcome).toBe('failed');
      expect(result.logs).toEqual([`poll-failed {"host":"HOST_A","reason":"host-answered-${String(status)}"}`]);
    }
  );

  it('also accepts a peer whose pin equals the entry next_pin', async () => {
    const result = await dial({ presents, pins: { state: 'pinned', accepted: [other.pin, presents.pin] } });

    expect(result.outcome).toBe('empty');
    expect(result.host.requests).toHaveLength(1);
  });
});
