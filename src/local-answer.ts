import type { Stats } from 'node:fs';
import { chmod, chown, lstat, unlink } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import type { PdqHash, PolicyContext } from './contract.js';
import type { LogFields } from './host-channel.js';
import {
  buildLocalAnswer,
  combineAssessments,
  parseLocalQuestion,
  type LocalAnswer,
} from './local-answer-wire.js';
import type { SafetyService } from './safety-service.js';

/** The only file in `src` that listens. Everything it answers comes from the service's own check and policy. */
export class LocalAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalAnswerError';
  }
}

export interface LocalAnswerOptions {
  readonly socketPath: string;
  /** The group that may connect, set on the socket file. Absent leaves the group the process runs in. */
  readonly socketGroupId?: number;
  readonly service: Pick<SafetyService, 'assess'>;
  /** The estate this service answers for, taken from its own configuration, never from a question. */
  readonly context: PolicyContext;
  /** Time from accepting a connection to its answer. Past it, the answer is "cannot answer". */
  readonly deadlineMs: number;
  /** Connections served at once. A connection past this is answered "busy" at once and closed. */
  readonly maxConcurrent: number;
  /** Bytes of one question, up to and including its newline. Larger is refused. */
  readonly maxQuestionBytes: number;
  readonly log: (event: string, fields: LogFields) => void;
}

export interface LocalAnswerCounts {
  /** Questions served, whatever their answer. Busy connections are not served and not counted. */
  readonly questions: number;
  /** Questions with at least one frame of quality below 50. A count only: no picture is identified. */
  readonly belowFifty: number;
}

export interface LocalAnswerListener {
  /** Stops accepting, waits for connections in hand (each ends within its deadline), then removes the socket file. */
  stop(): Promise<void>;
  counts(): LocalAnswerCounts;
}

/** A frame below this quality is counted in `belowFifty`. The answer does not depend on it. */
const LOW_QUALITY = 50;

/** Owner and group may connect; nobody else. Set before the socket exists, and again after, as a second check. */
const SOCKET_MODE = 0o660;
const UMASK_FOR_SOCKET = 0o117;
const NEWLINE = 0x0a;

class QuestionRefused extends Error {
  constructor() {
    super('question refused');
    this.name = 'QuestionRefused';
  }
}

interface Answered {
  readonly request?: string;
  readonly answer: LocalAnswer;
}

/**
 * Starts the listener on a Unix socket. One question per connection, one answer, then the
 * connection closes. Each connection has its own deadline, so one slow client holds only its
 * own slot and never delays another.
 */
export async function startLocalAnswer(options: LocalAnswerOptions): Promise<LocalAnswerListener> {
  assertPositive('deadlineMs', options.deadlineMs);
  assertPositive('maxConcurrent', options.maxConcurrent);
  assertPositive('maxQuestionBytes', options.maxQuestionBytes);

  await clearStaleSocket(options.socketPath);

  let active = 0;
  let questions = 0;
  let belowFifty = 0;
  // A client may half-close once its question is sent; the answer must still be written after that.
  const server: Server = createServer({ allowHalfOpen: true }, (socket) => accept(socket));

  const previousMask = process.umask(UMASK_FOR_SOCKET);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    await chmod(options.socketPath, SOCKET_MODE);
    if (options.socketGroupId !== undefined) await chown(options.socketPath, -1, options.socketGroupId);
  } catch {
    server.close();
    throw new LocalAnswerError('local answer: cannot listen on the configured socket path');
  } finally {
    process.umask(previousMask);
  }
  options.log('local-answer-listening', {});

  function accept(socket: Socket): void {
    // A client that resets mid-answer must not become an uncaught error.
    socket.on('error', () => undefined);
    if (active >= options.maxConcurrent) {
      options.log('local-answer', {});
      send(socket, buildLocalAnswer(undefined, { answer: 'cannot-answer', reason: 'busy' }));
      return;
    }
    active += 1;
    questions += 1;
    void serve(socket).finally(() => {
      active -= 1;
    });
  }

  /** Answers one connection. The deadline runs from accept; a slot is freed when the answer is sent. */
  async function serve(socket: Socket): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<'expired'>((resolve) => {
      timer = setTimeout(() => resolve('expired'), options.deadlineMs);
    });
    // Filled in as soon as the question reads, so a deadline answer can still carry its request number.
    const read: { request?: string } = {};
    try {
      const outcome = await Promise.race([answerFor(socket, read), expired]);
      if (outcome === 'expired') {
        options.log('local-answer', {});
        send(socket, buildLocalAnswer(read.request, { answer: 'cannot-answer', reason: 'deadline' }));
        return;
      }
      // The program log says that a question was answered and nothing else: a match is in the audit file only.
      options.log('local-answer', {});
      send(socket, buildLocalAnswer(outcome.request, outcome.answer));
    } finally {
      clearTimeout(timer);
    }
  }

  /** Never rejects: every failure becomes an answer. */
  async function answerFor(socket: Socket, read: { request?: string }): Promise<Answered> {
    let text: string;
    try {
      text = await readQuestion(socket, options.maxQuestionBytes);
    } catch {
      return { answer: { answer: 'cannot-answer', reason: 'refused' } };
    }
    const question = parseLocalQuestion(text);
    if (question === undefined) return { answer: { answer: 'cannot-answer', reason: 'refused' } };
    read.request = question.request;
    if (question.frames.some((frame) => frame.quality < LOW_QUALITY)) belowFifty += 1;
    // The first frame of a hash carries its quality into the audit record; a repeat does not change it.
    const qualities = new Map<PdqHash, number>();
    for (const frame of question.frames) if (!qualities.has(frame.hash)) qualities.set(frame.hash, frame.quality);
    // A picture's frames may repeat a fingerprint; each is asked once.
    const hashes = [...new Set(question.frames.map((frame) => frame.hash))];
    try {
      const assessments = await options.service.assess(hashes, options.context, qualities);
      return { request: question.request, answer: combineAssessments(assessments) };
    } catch {
      return { request: question.request, answer: { answer: 'cannot-answer', reason: 'unavailable' } };
    }
  }

  function send(socket: Socket, line: string): void {
    // The socket is destroyed once the answer is flushed, so a client that never reads frees nothing else.
    socket.end(line, () => socket.destroy());
  }

  let closing: Promise<void> | undefined;
  return {
    stop(): Promise<void> {
      closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
      }).then(async () => {
        await removeOwnSocket(options.socketPath);
        options.log('local-answer-stopped', { questions, belowFifty });
      });
      return closing;
    },
    counts(): LocalAnswerCounts {
      return { questions, belowFifty };
    },
  };
}

/** Reads up to the first newline, or to the end of the stream. Past the limit it refuses, and reads no further. */
function readQuestion(socket: Socket, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const cleanup = (): void => {
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      const newline = buffered.indexOf(NEWLINE);
      if (newline !== -1) {
        cleanup();
        if (newline > maxBytes) reject(new QuestionRefused());
        else resolve(buffered.subarray(0, newline).toString('utf8'));
        return;
      }
      if (buffered.length > maxBytes) {
        cleanup();
        reject(new QuestionRefused());
      }
    };
    const onEnd = (): void => {
      cleanup();
      if (buffered.length > maxBytes) reject(new QuestionRefused());
      else resolve(buffered.toString('utf8'));
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    // A connection destroyed at its deadline never ends, so its read is ended here too.
    const onClose = (): void => {
      cleanup();
      reject(new QuestionRefused());
    };
    socket.on('data', onData);
    socket.on('end', onEnd);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

async function clearStaleSocket(path: string): Promise<void> {
  let info: Stats;
  try {
    info = await lstat(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw new LocalAnswerError('local answer: the socket path cannot be inspected');
  }
  // A symbolic link or a regular file at the path is never removed: only a socket left by an earlier run.
  if (!info.isSocket()) throw new LocalAnswerError('local answer: the socket path is held by something that is not a socket');
  await unlink(path);
}

async function removeOwnSocket(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSocket()) await unlink(path);
  } catch {
    // Already gone is the state we want.
  }
}

function assertPositive(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be a positive, finite number`);
}
