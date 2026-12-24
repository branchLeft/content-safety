import { ArachnidPdqClient, type FetchLike } from './arachnid-client.js';
import { openAuditFile } from './audit-file.js';
import { RoutedAuditSink } from './audit.js';
import { openRotatingAuditFile } from './audit-rotating.js';
import type { HostConfig, ServiceConfig } from './config.js';
import { basicAuthorization, readSecretFile } from './credential.js';
import {
  HashSourceGauge,
  HashSourceGaugeError,
  readStartingState,
  renderHashSourceGauge,
  writeTextfileAtomic,
} from './hash-source-gauge.js';
import { HostChannel, type Logger } from './host-channel.js';
import { startLocalAnswer, type LocalAnswerListener } from './local-answer.js';
import { pinnedFetch } from './pinned-fetch.js';
import { PdqKnownMaterialCheck } from './pdq-known-material-check.js';
import { EstatePolicy } from './policy.js';
import { RequestSigner } from './request-signer.js';
import { SafetyService } from './safety-service.js';
import { InMemoryVerdictCache } from './verdict-cache.js';

export interface StartDeps {
  readonly log: Logger;
  /** The hash source's transport. A host never uses it. */
  readonly fetch?: FetchLike;
  /**
   * Wraps each host's pinned transport. It must call the transport it is given,
   * so it can observe an exchange but cannot take the pin away.
   */
  readonly wrapHostFetch?: (pinned: FetchLike) => FetchLike;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface RunningService {
  readonly hosts: number;
  /** Stops every channel, waits for answers in flight, then closes the audit file. */
  stop(): Promise<void>;
}

/** Starts the service; any failure first writes the hash source gauge down. */
export async function startService(config: ServiceConfig, deps: StartDeps): Promise<RunningService> {
  try {
    return await startUnguarded(config, deps);
  } catch (error) {
    // The process is about to exit, so the gauge must not keep a value from before the failure.
    await writeDownIfConfigured(config);
    throw error;
  }
}

/** Writes 0 on a best-effort basis: a directory that cannot be written must not hide the start-up error. */
async function writeDownIfConfigured(config: ServiceConfig): Promise<void> {
  const setting = config.hashSourceGauge;
  if (setting === undefined) return;
  await writeTextfileAtomic(setting.textfile, renderHashSourceGauge(false)).catch(() => undefined);
}

/**
 * Reads every secret and opens the audit file before dialling anything, so
 * a missing credential stops the process before it asks anyone for anything.
 */
async function startUnguarded(config: ServiceConfig, deps: StartDeps): Promise<RunningService> {
  const username = await readSecretFile(config.arachnid.usernameFile, 'hash source username');
  const password = await readSecretFile(config.arachnid.passwordFile, 'hash source password', {
    stripLineEndingOnly: true,
  });
  const authorization = basicAuthorization(username, password);
  const signingSeed = await readSecretFile(config.channel.signingKeyFile, 'request signing key');
  const signer = new RequestSigner(signingSeed);
  const matchesFile = await openAuditFile(config.audit.file);
  const lookupsConfig = config.audit.lookups;
  const lookupsFile =
    lookupsConfig === undefined
      ? undefined
      : await openRotatingAuditFile(lookupsConfig.file, {
          maxBytes: lookupsConfig.maxBytes,
          maxFiles: lookupsConfig.maxFiles,
        });
  const gauge = await startGauge(config, deps.log);

  const client = new ArachnidPdqClient({
    baseUrl: config.arachnid.baseUrl,
    authorization: () => authorization.reveal(),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
  const cache = new InMemoryVerdictCache({
    negativeTtlMs: config.cache.negativeTtlMs,
    ...(config.cache.maxEntries === undefined ? {} : { maxEntries: config.cache.maxEntries }),
  });
  const check = new PdqKnownMaterialCheck({
    lookup: client,
    cache,
    timeoutMs: config.arachnid.timeoutMs,
    onLookupFailure: (outcome) => {
      deps.log('hash-lookup-failed', { outcome });
      gauge?.recordFailure();
    },
    onLookupSuccess: () => gauge?.recordSuccess(),
    ...(config.arachnid.maxBatchSize === undefined ? {} : { maxBatchSize: config.arachnid.maxBatchSize }),
  });
  const service = new SafetyService({
    check,
    policy: new EstatePolicy(),
    audit: new RoutedAuditSink(
      (line) => (lookupsFile === undefined ? matchesFile.write(line) : lookupsFile.write(line)),
      (line) => matchesFile.write(line)
    ),
  });

  const localAnswer: LocalAnswerListener | undefined =
    config.localAnswer === undefined
      ? undefined
      : await startLocalAnswer({
          socketPath: config.localAnswer.socketPath,
          ...(config.localAnswer.socketGroupId === undefined ? {} : { socketGroupId: config.localAnswer.socketGroupId }),
          service,
          context: { kind: config.localAnswer.kind, safety: config.localAnswer.safety },
          deadlineMs: config.localAnswer.deadlineMs,
          maxConcurrent: config.localAnswer.maxConcurrent,
          maxQuestionBytes: config.localAnswer.maxQuestionBytes,
          log: deps.log,
        });

  const channels = config.hosts.map((host) => {
    const foreignPins = foreignPinsOf(config.hosts, host);
    const pinned = pinnedFetch({ pins: host.pins, foreignPins });
    return new HostChannel({
      host,
      assess: (hashes, context) => service.assess(hashes, context),
      signer,
      log: deps.log,
      pollTimeoutMs: config.channel.pollTimeoutMs,
      postTimeoutMs: config.channel.postTimeoutMs,
      minPollGapMs: config.channel.minPollGapMs,
      backoffBaseMs: config.channel.backoffBaseMs,
      backoffMaxMs: config.channel.backoffMaxMs,
      fetch: deps.wrapHostFetch === undefined ? pinned : deps.wrapHostFetch(pinned),
      foreignPins,
      ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
    });
  });
  for (const channel of channels) channel.start();

  let stopped: Promise<void> | undefined;
  return {
    hosts: channels.length,
    stop(): Promise<void> {
      stopped ??= Promise.all([
        ...channels.map((channel) => channel.stop()),
        localAnswer?.stop() ?? Promise.resolve(),
      ]).then(() => Promise.all([matchesFile.close(), lookupsFile?.close()]).then(() => undefined));
      return stopped;
    },
  };
}

/**
 * Starts the hash source gauge when a textfile is configured, and writes its starting state
 * now, so a directory that cannot be written stops the process before any lookup.
 */
async function startGauge(config: ServiceConfig, log: Logger): Promise<HashSourceGauge | undefined> {
  const setting = config.hashSourceGauge;
  if (setting === undefined) return undefined;
  const { textfile } = setting;
  const gauge = new HashSourceGauge({
    failuresBeforeDown: setting.failuresBeforeDown,
    publish: async (up) => {
      try {
        await writeTextfileAtomic(textfile, renderHashSourceGauge(up));
      } catch {
        throw new HashSourceGaugeError(`hash source gauge: ${textfile} cannot be written`);
      }
    },
    onPublishError: (reason) => log('hash-source-gauge-failed', { reason }),
  });
  await gauge.start(await readStartingState(textfile));
  return gauge;
}

/** The pins of every other entry, minus any this entry accepts itself. */
function foreignPinsOf(hosts: readonly HostConfig[], host: HostConfig): ReadonlySet<string> {
  const own = host.pins.state === 'pinned' ? host.pins.accepted : [];
  const others = hosts
    .filter((other) => other.id !== host.id)
    .flatMap((other) => (other.pins.state === 'pinned' ? other.pins.accepted : []));
  return new Set(others.filter((pin) => !own.includes(pin)));
}
