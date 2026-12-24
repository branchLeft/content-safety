import type { Assessment, PdqHash } from './contract.js';
import { parsePdqHash } from './pdq-hash.js';

/** The version of the local answer exchange. A question or answer with any other `v` is refused. */
export const LOCAL_ANSWER_VERSION = 1;

/** Most frames in one question. A larger question is refused whole, never cut short. */
export const MAX_FRAMES = 32;

/** The highest quality a frame may carry: the fingerprint's own score runs 0 to 100. */
export const MAX_QUALITY = 100;

/** An opaque request number, echoed back so a caller can match an answer to its question. */
export const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** Why an answer is "cannot answer". Every name is fixed; none carries a value from the question. */
export type CannotAnswerReason =
  | 'refused'
  | 'busy'
  | 'deadline'
  | 'unavailable'
  | 'context-rejected'
  | 'audit-unavailable';

export type LocalAnswer =
  | { readonly answer: 'clean' }
  | { readonly answer: 'listed' }
  | { readonly answer: 'cannot-answer'; readonly reason: CannotAnswerReason };

export interface LocalFrame {
  readonly hash: PdqHash;
  readonly quality: number;
}

export interface LocalQuestion {
  readonly request: string;
  readonly frames: readonly LocalFrame[];
}

type Obj = Record<string, unknown>;

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True only when the object carries exactly the named keys, no more and no fewer. */
function hasExactly(value: Obj, keys: readonly string[]): boolean {
  const present = Object.keys(value);
  return present.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/**
 * Reads one question. Strict: a key the version does not name, a missing key, a frame that is not a
 * PDQ hash, a quality outside 0 to 100, or more than MAX_FRAMES frames makes the whole question
 * unreadable, and an unreadable question is answered "cannot answer", never guessed at.
 */
export function parseLocalQuestion(text: string): LocalQuestion | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(payload) || !hasExactly(payload, ['v', 'request', 'frames'])) return undefined;
  if (payload.v !== LOCAL_ANSWER_VERSION) return undefined;
  const { request, frames } = payload;
  if (typeof request !== 'string' || !REQUEST_ID.test(request)) return undefined;
  if (!Array.isArray(frames) || frames.length === 0 || frames.length > MAX_FRAMES) return undefined;
  const out: LocalFrame[] = [];
  for (const entry of frames as readonly unknown[]) {
    if (!isObject(entry) || !hasExactly(entry, ['hash', 'quality'])) return undefined;
    const hash = parsePdqHash(entry.hash);
    const quality = entry.quality;
    if (hash === undefined) return undefined;
    if (typeof quality !== 'number' || !Number.isInteger(quality) || quality < 0 || quality > MAX_QUALITY) {
      return undefined;
    }
    out.push({ hash, quality });
  }
  return { request, frames: out };
}

/** One line of JSON, newline-terminated. The request number is left out when the question could not be read. */
export function buildLocalAnswer(request: string | undefined, answer: LocalAnswer): string {
  const body = request === undefined ? { v: LOCAL_ANSWER_VERSION, ...answer } : { v: LOCAL_ANSWER_VERSION, request, ...answer };
  return `${JSON.stringify(body)}\n`;
}

/**
 * Turns the per-hash assessments of one question into one answer. A known match wins over
 * everything, because it is a refusal whatever else is unknown. Otherwise one hold makes the
 * whole picture "cannot answer", and only a question where every hash is allowed is "clean".
 */
export function combineAssessments(assessments: readonly Assessment[]): LocalAnswer {
  if (assessments.length === 0) return { answer: 'cannot-answer', reason: 'unavailable' };
  if (assessments.some((a) => a.decision.action === 'refuse')) return { answer: 'listed' };
  const hold = assessments.find((a) => a.decision.action === 'hold');
  if (hold !== undefined && hold.decision.action === 'hold') {
    return { answer: 'cannot-answer', reason: hold.decision.reason };
  }
  return { answer: 'clean' };
}
