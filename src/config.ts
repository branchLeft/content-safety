import { isAbsolute } from 'node:path';
import { readFile } from 'node:fs/promises';
import type { SafetySpec, TenantKind } from '@branchleft/ghost-platform-render-core';
import { MAX_NEGATIVE_TTL_MS } from './verdict-cache.js';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * The peer identities an entry accepts. An entry without a usable pin is not
 * refused at load: it is refused each time it is dialled, by name, before any
 * connection is made, so one bad entry does not stop the others.
 */
export type HostPins =
  | { readonly state: 'pinned'; readonly accepted: readonly string[] }
  | { readonly state: 'refused'; readonly reason: 'pin-missing' | 'pin-malformed' };

/** How many hashes one host may have checked in a minute and in a day. */
export interface HostHashLimit {
  readonly maxHashesPerMinute: number;
  readonly maxHashesPerDay: number;
}

export interface HostConfig {
  readonly id: string;
  readonly kind: TenantKind;
  readonly safety: SafetySpec;
  /** The origin the service dials: https, never a path, never credentials in the URL. */
  readonly endpoint: string;
  readonly pins: HostPins;
  /** Absent when the entry sets neither key, which only a tenant entry may do. */
  readonly limit?: HostHashLimit;
}

export interface ServiceConfig {
  readonly arachnid: {
    readonly baseUrl: string;
    /** A path. One line: the API username, read once and never logged. */
    readonly usernameFile: string;
    /** A path to a different file. One line: the API password, read once and never logged. */
    readonly passwordFile: string;
    readonly timeoutMs: number;
    readonly maxBatchSize?: number;
  };
  readonly channel: {
    /** A path. The file holds the base64 of the 32-byte Ed25519 seed that signs requests to hosts. */
    readonly signingKeyFile: string;
    readonly pollTimeoutMs: number;
    readonly postTimeoutMs: number;
    readonly minPollGapMs: number;
    readonly backoffBaseMs: number;
    readonly backoffMaxMs: number;
  };
  readonly cache: { readonly negativeTtlMs: number; readonly maxEntries?: number };
  /**
   * Append-only JSON lines. `file` holds every match and every hold and is never deleted. `lookups` holds
   * ordinary clean lookups and is rotated, so its size stays bounded. Local mode requires `lookups`; elsewhere
   * it is optional, and when absent ordinary lookups go to `file` as they always did.
   */
  readonly audit: { readonly file: string; readonly lookups?: LookupsAuditConfig };
  readonly shutdownGraceMs: number;
  /** Absent means no gauge is written. */
  readonly hashSourceGauge?: HashSourceGaugeConfig;
  /** Absent means nothing listens: the service is then only a dialler, as before. */
  readonly localAnswer?: LocalAnswerConfig;
  readonly hosts: readonly HostConfig[];
}

export interface LookupsAuditConfig {
  readonly file: string;
  /** A file is renamed aside once a line would take it past this size. */
  readonly maxBytes: number;
  /** How many renamed-aside files are kept; the oldest is deleted. */
  readonly maxFiles: number;
}

export interface LocalAnswerConfig {
  /** An absolute path to a Unix socket. A socket file left by an earlier run is replaced; anything else is refused. */
  readonly socketPath: string;
  /** Sets the socket file's group, so that group can connect. Absent leaves the process's own group. */
  readonly socketGroupId?: number;
  /** The estate answered for. Both axes must be on: the policy refuses to act on a context with either off. */
  readonly kind: TenantKind;
  readonly safety: SafetySpec;
  readonly deadlineMs: number;
  readonly maxConcurrent: number;
  readonly maxQuestionBytes: number;
}

export interface HashSourceGaugeConfig {
  /** A path ending in .prom, in a directory the node_exporter textfile collector reads. */
  readonly textfile: string;
  readonly failuresBeforeDown: number;
}

// None of these names a real file or host. Budgets are incidental: the
// supplier's response time has not been measured.
const DEFAULTS = {
  arachnidTimeoutMs: 5_000,
  pollTimeoutMs: 40_000,
  postTimeoutMs: 5_000,
  minPollGapMs: 250,
  backoffBaseMs: 1_000,
  backoffMaxMs: 30_000,
  shutdownGraceMs: 10_000,
  hashSourceFailuresBeforeDown: 3,
  localAnswerDeadlineMs: 1_500,
  localAnswerMaxConcurrent: 8,
  localAnswerMaxQuestionBytes: 16 * 1024,
} as const;

const HOST_ID = /^[A-Za-z0-9._-]{1,64}$/;
/** A SHA-256 of a SubjectPublicKeyInfo, as lower-case hexadecimal. */
const PIN = /^[0-9a-f]{64}$/;

type Obj = Record<string, unknown>;

export async function loadConfig(path: string): Promise<ServiceConfig> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new ConfigError(`config: ${path} cannot be read`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ConfigError(`config: ${path} is not valid JSON`);
  }
  return parseConfig(parsed);
}

export function parseConfig(input: unknown): ServiceConfig {
  const root = object(input, 'config');
  noUnknownKeys(
    root,
    ['arachnid', 'channel', 'cache', 'audit', 'shutdownGraceMs', 'hashSourceGauge', 'localAnswer', 'hosts'],
    'config'
  );

  const arachnid = object(root.arachnid, 'arachnid');
  noUnknownKeys(arachnid, ['baseUrl', 'usernameFile', 'passwordFile', 'timeoutMs', 'maxBatchSize'], 'arachnid');
  const channel = object(root.channel, 'channel');
  noUnknownKeys(
    channel,
    ['signingKeyFile', 'pollTimeoutMs', 'postTimeoutMs', 'minPollGapMs', 'backoffBaseMs', 'backoffMaxMs'],
    'channel'
  );
  const cache = object(root.cache, 'cache');
  noUnknownKeys(cache, ['negativeTtlMs', 'maxEntries'], 'cache');
  const audit = object(root.audit, 'audit');
  noUnknownKeys(audit, ['file', 'lookups'], 'audit');
  const lookups = audit.lookups === undefined ? undefined : object(audit.lookups, 'audit.lookups');
  if (lookups !== undefined) noUnknownKeys(lookups, ['file', 'maxBytes', 'maxFiles'], 'audit.lookups');
  if (lookups === undefined && root.localAnswer !== undefined) {
    throw new ConfigError('config: audit.lookups is required in local mode');
  }

  const backoffBaseMs = positiveNumber(channel.backoffBaseMs ?? DEFAULTS.backoffBaseMs, 'channel.backoffBaseMs');
  const backoffMaxMs = positiveNumber(channel.backoffMaxMs ?? DEFAULTS.backoffMaxMs, 'channel.backoffMaxMs');
  if (backoffMaxMs < backoffBaseMs) {
    throw new ConfigError('config: channel.backoffMaxMs must be at least channel.backoffBaseMs');
  }
  const negativeTtlMs = positiveNumber(cache.negativeTtlMs, 'cache.negativeTtlMs');
  if (negativeTtlMs > MAX_NEGATIVE_TTL_MS) {
    throw new ConfigError(`config: cache.negativeTtlMs must be at most ${String(MAX_NEGATIVE_TTL_MS)}`);
  }

  const usernameFile = filePath(arachnid.usernameFile, 'arachnid.usernameFile');
  const passwordFile = filePath(arachnid.passwordFile, 'arachnid.passwordFile');
  if (usernameFile === passwordFile) {
    throw new ConfigError('config: arachnid.usernameFile and arachnid.passwordFile must be different files');
  }
  const auditFile = filePath(audit.file, 'audit.file');
  const lookupsFile = lookups === undefined ? undefined : filePath(lookups.file, 'audit.lookups.file');
  if (lookupsFile !== undefined && lookupsFile === auditFile) {
    throw new ConfigError('config: audit.file and audit.lookups.file must be different files');
  }

  return {
    arachnid: {
      baseUrl: transportUrl(arachnid.baseUrl, 'arachnid.baseUrl', true),
      usernameFile,
      passwordFile,
      timeoutMs: positiveNumber(arachnid.timeoutMs ?? DEFAULTS.arachnidTimeoutMs, 'arachnid.timeoutMs'),
      ...(arachnid.maxBatchSize === undefined
        ? {}
        : { maxBatchSize: positiveInteger(arachnid.maxBatchSize, 'arachnid.maxBatchSize') }),
    },
    channel: {
      signingKeyFile: filePath(channel.signingKeyFile, 'channel.signingKeyFile'),
      pollTimeoutMs: positiveNumber(channel.pollTimeoutMs ?? DEFAULTS.pollTimeoutMs, 'channel.pollTimeoutMs'),
      postTimeoutMs: positiveNumber(channel.postTimeoutMs ?? DEFAULTS.postTimeoutMs, 'channel.postTimeoutMs'),
      minPollGapMs: nonNegativeNumber(channel.minPollGapMs ?? DEFAULTS.minPollGapMs, 'channel.minPollGapMs'),
      backoffBaseMs,
      backoffMaxMs,
    },
    cache: {
      negativeTtlMs,
      ...(cache.maxEntries === undefined ? {} : { maxEntries: positiveInteger(cache.maxEntries, 'cache.maxEntries') }),
    },
    audit: {
      file: auditFile,
      ...(lookups === undefined || lookupsFile === undefined
        ? {}
        : {
            lookups: {
              file: lookupsFile,
              maxBytes: positiveInteger(lookups.maxBytes, 'audit.lookups.maxBytes'),
              maxFiles: positiveInteger(lookups.maxFiles, 'audit.lookups.maxFiles'),
            },
          }),
    },
    shutdownGraceMs: nonNegativeNumber(root.shutdownGraceMs ?? DEFAULTS.shutdownGraceMs, 'shutdownGraceMs'),
    ...(root.hashSourceGauge === undefined ? {} : { hashSourceGauge: hashSourceGaugeOf(root.hashSourceGauge) }),
    ...(root.localAnswer === undefined ? {} : { localAnswer: localAnswerOf(root.localAnswer) }),
    hosts: hosts(root.hosts, root.localAnswer !== undefined),
  };
}

function hashSourceGaugeOf(value: unknown): HashSourceGaugeConfig {
  const gauge = object(value, 'hashSourceGauge');
  noUnknownKeys(gauge, ['textfile', 'failuresBeforeDown'], 'hashSourceGauge');
  const textfile = filePath(gauge.textfile, 'hashSourceGauge.textfile');
  if (!textfile.endsWith('.prom')) throw new ConfigError('config: hashSourceGauge.textfile must end in .prom');
  return {
    textfile,
    failuresBeforeDown:
      gauge.failuresBeforeDown === undefined
        ? DEFAULTS.hashSourceFailuresBeforeDown
        : positiveInteger(gauge.failuresBeforeDown, 'hashSourceGauge.failuresBeforeDown'),
  };
}

function localAnswerOf(value: unknown): LocalAnswerConfig {
  const local = object(value, 'localAnswer');
  noUnknownKeys(
    local,
    ['socketPath', 'socketGroupId', 'kind', 'safety', 'deadlineMs', 'maxConcurrent', 'maxQuestionBytes'],
    'localAnswer'
  );
  const socketPath = filePath(local.socketPath, 'localAnswer.socketPath');
  if (!isAbsolute(socketPath)) throw new ConfigError('config: localAnswer.socketPath must be an absolute path');
  if (local.kind !== 'demo' && local.kind !== 'tenant') {
    throw new ConfigError('config: localAnswer.kind must be "demo" or "tenant"');
  }
  const safety = object(local.safety, 'localAnswer.safety');
  noUnknownKeys(safety, ['near', 'exact'], 'localAnswer.safety');
  if (safety.near !== true || safety.exact !== true) {
    throw new ConfigError('config: localAnswer.safety.near and .exact must both be true');
  }
  const deadlineMs = local.deadlineMs === undefined ? DEFAULTS.localAnswerDeadlineMs : positiveNumber(local.deadlineMs, 'localAnswer.deadlineMs');
  return {
    socketPath,
    ...(local.socketGroupId === undefined ? {} : { socketGroupId: nonNegativeInteger(local.socketGroupId, 'localAnswer.socketGroupId') }),
    kind: local.kind,
    safety: { near: true, exact: true },
    deadlineMs,
    maxConcurrent:
      local.maxConcurrent === undefined ? DEFAULTS.localAnswerMaxConcurrent : positiveInteger(local.maxConcurrent, 'localAnswer.maxConcurrent'),
    maxQuestionBytes:
      local.maxQuestionBytes === undefined
        ? DEFAULTS.localAnswerMaxQuestionBytes
        : positiveInteger(local.maxQuestionBytes, 'localAnswer.maxQuestionBytes'),
  };
}

function hosts(value: unknown, local: boolean): readonly HostConfig[] {
  if (local) {
    // Local mode dials no host: a host list is absent or empty, never named.
    if (value === undefined) return [];
    if (Array.isArray(value) && value.length === 0) return [];
    throw new ConfigError('config: hosts must be absent or empty in local mode: local mode dials no host');
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError('config: hosts must be a non-empty array');
  }
  const seen = new Set<string>();
  return (value as readonly unknown[]).map((entry, index): HostConfig => {
    const where = `hosts[${String(index)}]`;
    const host = object(entry, where);
    noUnknownKeys(
      host,
      ['id', 'kind', 'safety', 'endpoint', 'pin', 'next_pin', 'maxHashesPerMinute', 'maxHashesPerDay'],
      where
    );
    const id = host.id;
    if (typeof id !== 'string' || !HOST_ID.test(id)) {
      throw new ConfigError(`config: ${where}.id must match ${String(HOST_ID)}`);
    }
    if (seen.has(id)) throw new ConfigError(`config: ${where}.id repeats an earlier host`);
    seen.add(id);
    if (host.kind !== 'demo' && host.kind !== 'tenant') {
      throw new ConfigError(`config: ${where}.kind must be "demo" or "tenant"`);
    }
    const safety = object(host.safety, `${where}.safety`);
    noUnknownKeys(safety, ['near', 'exact'], `${where}.safety`);
    if (typeof safety.near !== 'boolean' || typeof safety.exact !== 'boolean') {
      throw new ConfigError(`config: ${where}.safety.near and .exact must be booleans`);
    }
    const limit = hashLimitOf(host, id, host.kind);
    return {
      id,
      kind: host.kind,
      safety: { near: safety.near, exact: safety.exact },
      endpoint: transportUrl(host.endpoint, `${where}.endpoint`, false),
      pins: pinsOf(host.pin, host.next_pin),
      ...(limit === undefined ? {} : { limit }),
    };
  });
}

/** Both keys or neither. A demo entry must set both. */
function hashLimitOf(host: Obj, id: string, kind: TenantKind): HostHashLimit | undefined {
  const perMinute = host.maxHashesPerMinute;
  const perDay = host.maxHashesPerDay;
  if (perMinute === undefined && perDay === undefined) {
    if (kind === 'demo') {
      throw new ConfigError(`config: host ${id} is a demo host and must set maxHashesPerMinute and maxHashesPerDay`);
    }
    return undefined;
  }
  if (perMinute === undefined || perDay === undefined) {
    throw new ConfigError(`config: host ${id} must set both maxHashesPerMinute and maxHashesPerDay, or neither`);
  }
  const minute = wholeHashLimit(perMinute, id, 'maxHashesPerMinute');
  const day = wholeHashLimit(perDay, id, 'maxHashesPerDay');
  if (day < minute) {
    throw new ConfigError(`config: host ${id} maxHashesPerDay must be at least maxHashesPerMinute`);
  }
  return { maxHashesPerMinute: minute, maxHashesPerDay: day };
}

function wholeHashLimit(value: unknown, id: string, key: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ConfigError(`config: host ${id} ${key} must be a whole number of 1 or more`);
  }
  return value;
}

function pinsOf(pin: unknown, nextPin: unknown): HostPins {
  if (pin === undefined) return { state: 'refused', reason: 'pin-missing' };
  if (typeof pin !== 'string' || !PIN.test(pin)) return { state: 'refused', reason: 'pin-malformed' };
  if (nextPin !== undefined && (typeof nextPin !== 'string' || !PIN.test(nextPin))) {
    return { state: 'refused', reason: 'pin-malformed' };
  }
  return { state: 'pinned', accepted: nextPin === undefined ? [pin] : [pin, nextPin] };
}

/**
 * Plain http only for loopback, and only where no pin applies; anything else
 * must be https, because an unauthenticated peer would be an oracle for which
 * hashes are listed. A host is always pinned, so its endpoint is never plain.
 */
function transportUrl(value: unknown, name: string, loopbackAllowed: boolean): string {
  if (typeof value !== 'string') throw new ConfigError(`config: ${name} must be a URL string`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`config: ${name} is not a URL`);
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(url.hostname);
  if (url.protocol !== 'https:' && !(loopbackAllowed && url.protocol === 'http:' && loopback)) {
    const note = loopbackAllowed ? ' (http is accepted for loopback only)' : '';
    throw new ConfigError(`config: ${name} must be https${note}`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new ConfigError(`config: ${name} must not carry credentials`);
  }
  if (url.search !== '' || url.hash !== '') {
    throw new ConfigError(`config: ${name} must not carry a query or fragment`);
  }
  if (url.pathname !== '/') {
    throw new ConfigError(`config: ${name} must be an origin with no path`);
  }
  return url.origin;
}

function filePath(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ConfigError(`config: ${name} is required and names a file on this host`);
  }
  return value;
}

function object(value: unknown, name: string): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigError(`config: ${name} must be an object`);
  }
  return value as Obj;
}

function noUnknownKeys(value: Obj, allowed: readonly string[], name: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new ConfigError(`config: ${name} has an unknown key`);
  }
}

function positiveNumber(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ConfigError(`config: ${name} must be a positive number`);
  }
  return value;
}

function nonNegativeNumber(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new ConfigError(`config: ${name} must be zero or a positive number`);
  }
  return value;
}

function positiveInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ConfigError(`config: ${name} must be a positive integer`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new ConfigError(`config: ${name} must be a whole number of zero or more`);
  }
  return value;
}
