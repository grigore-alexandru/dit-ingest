import fs from 'node:fs';
import os from 'node:os';
import type { Clock } from '../clock/index.js';

export interface LockInfo {
  pid: number;
  hostname: string;
  startedAtUtc: string;
  app: 'dit-ingest';
  purpose: string;
}

/** `process.kill(pid, 0)` semantics: EPERM means the process exists but belongs to someone else. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function makeLockInfo(purpose: string, clock: Clock): LockInfo {
  return {
    pid: process.pid,
    hostname: os.hostname(),
    startedAtUtc: clock.nowUtcIso(),
    app: 'dit-ingest',
    purpose,
  };
}

/** Parses a lock file body; returns undefined for anything that is not a well-formed LockInfo. */
export function parseLockInfo(text: string): LockInfo | undefined {
  try {
    const v = JSON.parse(text) as Partial<LockInfo> | null;
    if (
      v !== null &&
      typeof v === 'object' &&
      typeof v.pid === 'number' &&
      typeof v.hostname === 'string' &&
      typeof v.startedAtUtc === 'string' &&
      typeof v.purpose === 'string' &&
      v.app === 'dit-ingest'
    ) {
      return v as LockInfo;
    }
  } catch {
    // fall through
  }
  return undefined;
}

export function readLockInfo(lockPath: string): LockInfo | undefined | 'missing' {
  let text: string;
  try {
    text = fs.readFileSync(lockPath, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw e;
  }
  return parseLockInfo(text);
}

/** Removes the lock file only if it still names this process (never deletes someone else's lock). */
export function removeOwnLock(lockPath: string): void {
  const info = readLockInfo(lockPath);
  if (info === 'missing') return;
  if (info !== undefined && (info.pid !== process.pid || info.hostname !== os.hostname())) return;
  fs.rmSync(lockPath, { force: true });
}
