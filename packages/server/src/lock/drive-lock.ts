import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import type { Clock } from '../clock/index.js';
import { DitError } from '../errors/index.js';
import {
  isPidAlive,
  makeLockInfo,
  readLockInfo,
  removeOwnLock,
  type LockInfo,
} from './lock-file.js';

/** Gate for every write under a drive root; implemented in phase 2. */
export interface WriteGuard {
  assertWritable(absPath: string): void;
}

function lockedError(
  holder: LockInfo | undefined,
  lockPath: string,
  foreignHost: boolean,
): DitError {
  return new DitError(
    'LOCKED',
    foreignHost
      ? `Drive is locked by another computer (${holder?.hostname ?? 'unknown'}); it is never taken over automatically.`
      : 'Drive is locked by another running DIT Ingest operation.',
    { lockPath, holder: holder ?? null, foreignHost },
  );
}

/**
 * Locks a drive via `<driveRoot>/_DIT/.lock`. Every write is validated by the guard first.
 * Same-host dead pid = stale and taken over; foreign host or unreadable lock = LOCKED, never auto-taken.
 */
export function acquireDriveLock(
  driveRoot: string,
  purpose: string,
  clock: Clock,
  guard: WriteGuard,
): Promise<{ release(): Promise<void> }> {
  const ditDir = nodePath.join(driveRoot, '_DIT');
  const lockPath = nodePath.join(ditDir, '.lock');
  const info = makeLockInfo(purpose, clock);

  const create = (): boolean => {
    guard.assertWritable(lockPath);
    try {
      fs.writeFileSync(lockPath, JSON.stringify(info), { flag: 'wx' });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw e;
    }
  };

  try {
    guard.assertWritable(ditDir);
    fs.mkdirSync(ditDir, { recursive: true });

    if (!create()) {
      const holder = readLockInfo(lockPath);
      if (holder === 'missing') {
        if (!create()) throw lockedError(undefined, lockPath, false);
      } else if (holder === undefined) {
        throw lockedError(undefined, lockPath, false);
      } else if (holder.hostname !== os.hostname()) {
        throw lockedError(holder, lockPath, true);
      } else if (isPidAlive(holder.pid)) {
        throw lockedError(holder, lockPath, false);
      } else {
        guard.assertWritable(lockPath);
        fs.rmSync(lockPath, { force: true });
        if (!create()) throw lockedError(undefined, lockPath, false);
      }
    }
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }

  let released = false;
  return Promise.resolve({
    release() {
      if (!released) {
        released = true;
        guard.assertWritable(lockPath);
        removeOwnLock(lockPath);
      }
      return Promise.resolve();
    },
  });
}
