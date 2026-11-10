import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import nodePath from 'node:path';
import type { Clock } from '../clock/index.js';
import type { AppPaths } from '../config/index.js';
import { DitError } from '../errors/index.js';
import {
  isPidAlive,
  makeLockInfo,
  readLockInfo,
  removeOwnLock,
  type LockInfo,
} from './lock-file.js';

export type { LockInfo } from './lock-file.js';

function lockedError(holder: LockInfo | undefined, lockFile: string): DitError {
  return new DitError(
    'LOCKED',
    holder
      ? `Another DIT Ingest instance is running (pid ${String(holder.pid)} on ${holder.hostname}).`
      : 'Another DIT Ingest instance holds the lock (unreadable lock file).',
    { lockFile, holder: holder ?? null },
  );
}

function tryCreate(lockFile: string, info: LockInfo): boolean {
  try {
    fs.writeFileSync(lockFile, JSON.stringify(info), { flag: 'wx' });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
}

function bindPort(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'EADDRINUSE') {
        reject(
          new DitError(
            'LOCKED',
            `Port ${String(port)} on 127.0.0.1 is already in use.`,
            { port },
            { cause: e },
          ),
        );
      } else {
        reject(e);
      }
    });
    server.listen(port, '127.0.0.1', () => {
      resolve(server);
    });
  });
}

/**
 * Single-instance guard: exclusive-create `paths.lockFile`, then hold 127.0.0.1:port.
 * A lock whose pid is dead on this host is stale and taken over; a live holder or a foreign host is LOCKED.
 */
export async function acquireInstanceLock(
  paths: AppPaths,
  port: number,
  clock: Clock,
  opts: { holdPort?: boolean } = {},
): Promise<{ release(): Promise<void> }> {
  fs.mkdirSync(nodePath.dirname(paths.lockFile), { recursive: true });
  const info = makeLockInfo('server', clock);

  if (!tryCreate(paths.lockFile, info)) {
    const holder = readLockInfo(paths.lockFile);
    if (holder === 'missing') {
      // Released between our attempts: a single retry decides.
      if (!tryCreate(paths.lockFile, info)) throw lockedError(undefined, paths.lockFile);
    } else if (holder === undefined) {
      // Unparseable content: cannot prove staleness, so never take it over.
      throw lockedError(undefined, paths.lockFile);
    } else if (holder.hostname !== os.hostname() || isPidAlive(holder.pid)) {
      throw lockedError(holder, paths.lockFile);
    } else {
      fs.rmSync(paths.lockFile, { force: true });
      if (!tryCreate(paths.lockFile, info)) throw lockedError(undefined, paths.lockFile);
    }
  }

  // `holdPort: false`: the caller binds the port itself right after (the API server does).
  let server: net.Server | null = null;
  if (opts.holdPort ?? true) {
    try {
      server = await bindPort(port);
    } catch (e) {
      removeOwnLock(paths.lockFile);
      throw e;
    }
  }

  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      const held = server;
      if (held !== null) {
        await new Promise<void>((resolve) => {
          held.close(() => {
            resolve();
          });
        });
      }
      removeOwnLock(paths.lockFile);
    },
  };
}
