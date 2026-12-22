import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

/**
 * A throwaway TLS identity for a stand-in host, made in memory. Nothing here
 * is, or resembles, a real key or a real name.
 */
export interface TlsIdentity {
  /** PEM, PKCS#8. */
  readonly key: string;
  /** PEM. A self-signed P-256 certificate. */
  readonly cert: string;
  /** SHA-256 of the certificate's SubjectPublicKeyInfo, lower-case hex: the value an entry pins. */
  readonly pin: string;
}

export interface IdentityOptions {
  readonly notBefore?: Date;
  readonly notAfter?: Date;
}

const OID_COMMON_NAME = '2.5.4.3';
const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2';

/**
 * Builds the certificate in DER by hand: Node has no certificate builder, and
 * the system openssl cannot set a validity in the past. Node parses the result
 * as a certificate, which is the check that matters.
 */
export function makeTlsIdentity(options: IdentityOptions = {}): TlsIdentity {
  const day = 24 * 60 * 60 * 1000;
  const notBefore = options.notBefore ?? new Date(Date.now() - day);
  const notAfter = options.notAfter ?? new Date(Date.now() + 3650 * day);
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const serial = randomBytes(16);
  // A positive INTEGER with no leading zero byte: DER forbids the padding that a zero first byte needs.
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x40;
  const name = seq(set(seq(oid(OID_COMMON_NAME), utf8('stand-in-host'))));
  const algorithm = seq(oid(OID_ECDSA_SHA256));
  const tbs = seq(
    tlv(0xa0, int(Buffer.from([2]))),
    int(serial),
    algorithm,
    name,
    seq(generalizedTime(notBefore), generalizedTime(notAfter)),
    name,
    spki
  );
  const signature = sign('sha256', tbs, privateKey);
  const certificate = seq(tbs, algorithm, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64').match(/.{1,64}/g)?.join('\n') ?? ''}\n-----END CERTIFICATE-----\n`,
    pin: createHash('sha256').update(spki).digest('hex'),
  };
}

function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodedLength(content.length), content]);
}

function encodedLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

const seq = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts));
const set = (...parts: Buffer[]): Buffer => tlv(0x31, Buffer.concat(parts));
const int = (value: Buffer): Buffer => tlv(0x02, value);
const utf8 = (value: string): Buffer => tlv(0x0c, Buffer.from(value, 'utf8'));
const oid = (dotted: string): Buffer => {
  const [first = 0, second = 0, ...rest] = dotted.split('.').map(Number);
  const bytes: number[] = [first * 40 + second];
  for (const arc of rest) {
    const groups: number[] = [arc & 0x7f];
    for (let value = arc >> 7; value > 0; value >>= 7) groups.unshift((value & 0x7f) | 0x80);
    bytes.push(...groups);
  }
  return tlv(0x06, Buffer.from(bytes));
};
const generalizedTime = (date: Date): Buffer =>
  tlv(0x18, Buffer.from(date.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:T]/g, ''), 'ascii'));
