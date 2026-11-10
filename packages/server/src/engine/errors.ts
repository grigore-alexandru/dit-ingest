import { DitError, isDitError } from '../errors/index.js';
import { errnoCode, type IoProvider } from './io.js';

/** Thrown when the job was paused/cancelled while work was in flight. */
export class AbortedError extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortedError';
  }
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new AbortedError();
}

export function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function exists(io: IoProvider, path: string): Promise<boolean> {
  try {
    await io.stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Job-level destination problems pause the job; anything else is a per-file failure on that destination. */
export async function classifyDestinationError(
  io: IoProvider,
  e: unknown,
  destinationId: string,
  destRoot: string,
): Promise<DitError> {
  if (e instanceof AbortedError) throw e;
  if (isDitError(e)) return e;
  const code = errnoCode(e);
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    return new DitError(
      'NO_SPACE',
      'destination is full',
      { destinationId, destRoot },
      { cause: e },
    );
  }
  if (!(await exists(io, destRoot))) {
    return new DitError(
      'DESTINATION_GONE',
      'destination disappeared',
      { destinationId, destRoot },
      { cause: e },
    );
  }
  return new DitError(
    'INTERNAL',
    `destination I/O error: ${messageOf(e)}`,
    { destinationId, errno: code },
    { cause: e },
  );
}

/** SOURCE_GONE with scope 'device' when the source root is gone (card removed), 'file' when only the file is. */
export async function classifySourceError(
  io: IoProvider,
  e: unknown,
  sourceRoot: string | null,
  path: string,
): Promise<DitError> {
  if (e instanceof AbortedError) throw e;
  if (isDitError(e)) return e;
  if (sourceRoot !== null && !(await exists(io, sourceRoot))) {
    return new DitError(
      'SOURCE_GONE',
      'source disappeared',
      { scope: 'device', sourceRoot, path },
      { cause: e },
    );
  }
  const code = errnoCode(e);
  if (code === 'ENOENT') {
    return new DitError(
      'SOURCE_GONE',
      'source file disappeared',
      { scope: 'file', path },
      { cause: e },
    );
  }
  return new DitError(
    'READ_ERROR',
    `source read error: ${messageOf(e)}`,
    { path, errno: code },
    { cause: e },
  );
}

export function isJobLevel(e: DitError): boolean {
  return (
    e.code === 'NO_SPACE' ||
    e.code === 'DESTINATION_GONE' ||
    (e.code === 'SOURCE_GONE' && e.details.scope === 'device')
  );
}
