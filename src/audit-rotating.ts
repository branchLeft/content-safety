import { rename, rm, stat } from 'node:fs/promises';
import { openAuditFile, type AuditFile } from './audit-file.js';

export interface RotationBounds {
  /** A line that would take the file past this size starts a new file first. */
  readonly maxBytes: number;
  /** Renamed-aside files kept beside the live one; the oldest is deleted. At least 1. */
  readonly maxFiles: number;
}

/**
 * An append-only audit file whose size and number of old files are bounded. Only ordinary lookups
 * are written here: a file rotated aside is deleted, so a match or hold never goes to this file.
 * Writes stay in order, and a line is durable before its write resolves, as in openAuditFile.
 */
export async function openRotatingAuditFile(path: string, bounds: RotationBounds): Promise<AuditFile> {
  let current: AuditFile = await openAuditFile(path);
  let bytes = (await stat(path)).size;
  let gate: Promise<void> = Promise.resolve();

  const rotate = async (): Promise<void> => {
    await current.close();
    await rm(`${path}.${String(bounds.maxFiles)}`, { force: true });
    for (let n = bounds.maxFiles - 1; n >= 1; n -= 1) {
      await renameIfPresent(`${path}.${String(n)}`, `${path}.${String(n + 1)}`);
    }
    await rename(path, `${path}.1`);
    current = await openAuditFile(path);
    bytes = 0;
  };

  return {
    write(line: string): Promise<void> {
      const size = Buffer.byteLength(line, 'utf8');
      let pending: Promise<void> = Promise.resolve();
      const queued = gate.then(async () => {
        if (bytes > 0 && bytes + size > bounds.maxBytes) await rotate();
        bytes += size;
        pending = current.write(line);
      });
      gate = queued.then(() => undefined, () => undefined);
      return queued.then(() => pending);
    },
    close(): Promise<void> {
      return gate.then(() => current.close());
    },
  };
}

async function renameIfPresent(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
