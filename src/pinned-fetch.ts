import { createHash, type X509Certificate } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { connect, type TLSSocket } from 'node:tls';
import type { FetchLike } from './arachnid-client.js';
import type { HostPins } from './config.js';

/** Why a peer was refused. Fixed names only: nothing the peer sent is carried. */
export type PeerRefusalReason =
  | 'pin-missing'
  | 'pin-malformed'
  | 'tls-below-1.3'
  | 'cert-expired'
  | 'pin-mismatch'
  | 'pin-of-other-entry';

/** A host answer the client cannot hand on, such as a status outside 200 to 599. Carries a fixed reason only. */
export class BadAnswer extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'BadAnswer';
  }
}

export class PeerRefusal extends Error {
  constructor(readonly reason: PeerRefusalReason) {
    super(`peer refused: ${reason}`);
    this.name = 'PeerRefusal';
  }
}

export interface PinnedFetchOptions {
  readonly pins: HostPins;
  /** Pins of the other entries. A peer that offers one of these, and none of this entry's, is another machine. */
  readonly foreignPins: ReadonlySet<string>;
  readonly now?: () => number;
}

/**
 * A FetchLike for one host entry. The peer is verified during the TLS
 * handshake, and only a verified connection carries a request. A refusal
 * throws `PeerRefusal` before any request bytes are written.
 *
 * The certificate is self-signed, so no certificate authority is consulted
 * and no name is matched: the pin is the whole of the identity check.
 */
export function pinnedFetch(options: PinnedFetchOptions): FetchLike {
  const now = options.now ?? Date.now;
  return async (url, init) => {
    const pins = options.pins;
    if (pins.state === 'refused') throw new PeerRefusal(pins.reason);
    const target = new URL(url);
    const socket = await verifiedSocket(target, pins.accepted, options.foreignPins, now, init.signal);
    return exchange(socket, target, init);
  };
}

/** The SHA-256, as lower-case hex, of a certificate's SubjectPublicKeyInfo. */
export function pinOf(certificate: X509Certificate): string {
  return createHash('sha256').update(certificate.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
}

function verifiedSocket(
  target: URL,
  accepted: readonly string[],
  foreign: ReadonlySet<string>,
  now: () => number,
  signal: AbortSignal | null | undefined
): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    let settled = false;
    const socket = connect({
      host: target.hostname.replace(/^\[(.*)\]$/, '$1'),
      port: target.port === '' ? 443 : Number(target.port),
      minVersion: 'TLSv1.3',
      rejectUnauthorized: false,
      checkServerIdentity: () => undefined,
    });
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      reject(error);
    };
    const onAbort = (): void => fail(signal?.reason);

    if (signal?.aborted === true) {
      fail(signal.reason);
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    socket.once('error', (error: Error) => {
      fail(signal?.aborted === true ? signal.reason : isVersionRefusal(error) ? new PeerRefusal('tls-below-1.3') : error);
    });
    socket.once('close', () => fail(new Error('connection closed before the handshake finished')));
    socket.once('secureConnect', () => {
      // An exception here would be thrown inside the socket's event, not returned to the caller.
      let refusal: PeerRefusalReason | undefined;
      try {
        refusal = judge(socket, accepted, foreign, now());
      } catch (error) {
        fail(error);
        return;
      }
      if (refusal !== undefined) {
        fail(new PeerRefusal(refusal));
        return;
      }
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(socket);
    });
  });
}

/** The first failed check decides the refusal. The order: version, expiry, own pin, then another entry's pin. */
function judge(
  socket: TLSSocket,
  accepted: readonly string[],
  foreign: ReadonlySet<string>,
  at: number
): PeerRefusalReason | undefined {
  if (socket.getProtocol() !== 'TLSv1.3') return 'tls-below-1.3';
  const certificate = socket.getPeerX509Certificate();
  if (certificate === undefined) return 'pin-mismatch';
  // An unreadable expiry is treated as expired: a refusal is the safe reading.
  if (!(Date.parse(certificate.validTo) > at)) return 'cert-expired';
  const pin = pinOf(certificate);
  if (accepted.includes(pin)) return undefined;
  return foreign.has(pin) ? 'pin-of-other-entry' : 'pin-mismatch';
}

/** A peer that offers only TLS below 1.3 fails the handshake with a protocol-version alert or error. */
function isVersionRefusal(error: Error): boolean {
  const code = (error as Error & { code?: unknown }).code;
  return typeof code === 'string' && /PROTOCOL_VERSION|UNSUPPORTED_PROTOCOL/.test(code);
}

/** Sends one request over a socket that has already been verified. The socket is handed over, never dialled again. */
function exchange(socket: TLSSocket, target: URL, init: RequestInit): Promise<Response> {
  if (typeof init.body !== 'string' && init.body !== undefined && init.body !== null) {
    socket.destroy();
    return Promise.reject(new TypeError('only a string body is sent to a host'));
  }
  return new Promise<Response>((resolve, reject) => {
    const request = httpsRequest(
      {
        hostname: target.hostname.replace(/^\[(.*)\]$/, '$1'),
        port: target.port === '' ? 443 : Number(target.port),
        path: `${target.pathname}${target.search}`,
        method: init.method ?? 'GET',
        headers: headerRecord(init.headers),
        createConnection: () => socket,
        ...(init.signal === undefined || init.signal === null ? {} : { signal: init.signal }),
      },
      (incoming) => {
        // Any throw here would surface as an uncaught exception in the socket's event and end the process.
        try {
          const status = incoming.statusCode ?? 0;
          if (status < 200 || status > 599) throw new BadAnswer(`host-answered-${String(status)}`);
          if (status === 204 || status === 205 || status === 304) {
            incoming.resume();
            resolve(new Response(null, { status }));
            return;
          }
          // Read as the bytes arrive; cancelling destroys the connection, so nothing more is read.
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              incoming.on('data', (chunk: Buffer) => {
                try {
                  controller.enqueue(new Uint8Array(chunk));
                } catch {
                  incoming.destroy();
                }
              });
              incoming.on('end', () => {
                try {
                  controller.close();
                } catch {
                  // Already closed or cancelled: nothing left to deliver.
                }
              });
              incoming.on('error', (error) => controller.error(error));
            },
            cancel() {
              incoming.destroy();
            },
          });
          resolve(new Response(body, { status }));
        } catch (error) {
          incoming.destroy();
          socket.destroy();
          reject(error);
        }
      }
    );
    request.on('error', reject);
    request.end(init.body ?? undefined);
  });
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  new Headers(headers).forEach((value, name) => {
    record[name] = value;
  });
  return record;
}
