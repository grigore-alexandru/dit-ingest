import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeClock } from '../clock/index.js';
import { resolveAppPaths } from '../config/index.js';
import { DitError, isDitError } from '../errors/index.js';
import { acquireDriveLock, acquireInstanceLock, type WriteGuard } from './index.js';
import type { LockInfo } from './lock-file.js';

const clock = createFakeClock(Date.UTC(2026, 0, 1));
const permissive: WriteGuard = { assertWritable: () => undefined };

function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', '0']);
  return r.pid;
}

function readInfo(p: string): LockInfo {
  return JSON.parse(fs.readFileSync(p, 'utf8')) as LockInfo;
}

function info(over: Partial<LockInfo>): LockInfo {
  return {
    pid: process.pid,
    hostname: os.hostname(),
    startedAtUtc: 'x',
    app: 'dit-ingest',
    purpose: 'test',
    ...over,
  };
}

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-lock-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('acquireInstanceLock', () => {
  const paths = () => resolveAppPaths({ env: { DIT_DATA_DIR: tmp } });

  it('rejects a second acquire in the same process with LOCKED and holder info', async () => {
    const a = await acquireInstanceLock(paths(), 0, clock);
    const err = await acquireInstanceLock(paths(), 0, clock).catch((e: unknown) => e);
    expect(isDitError(err, 'LOCKED')).toBe(true);
    expect((err as DitError).details.holder).toMatchObject({ pid: process.pid });
    await a.release();
    expect(fs.existsSync(paths().lockFile)).toBe(false);
    const b = await acquireInstanceLock(paths(), 0, clock);
    await b.release();
  });

  it('takes over a stale lock whose pid is dead on this host', async () => {
    fs.writeFileSync(paths().lockFile, JSON.stringify(info({ pid: deadPid() })));
    const lock = await acquireInstanceLock(paths(), 0, clock);
    expect(readInfo(paths().lockFile).pid).toBe(process.pid);
    await lock.release();
  });

  it('never takes over a lock from another host', async () => {
    fs.writeFileSync(
      paths().lockFile,
      JSON.stringify(info({ pid: deadPid(), hostname: 'other-host.invalid' })),
    );
    await expect(acquireInstanceLock(paths(), 0, clock)).rejects.toMatchObject({ code: 'LOCKED' });
    expect(readInfo(paths().lockFile).hostname).toBe('other-host.invalid');
  });

  it('never takes over an unreadable lock file', async () => {
    fs.writeFileSync(paths().lockFile, 'garbage');
    await expect(acquireInstanceLock(paths(), 0, clock)).rejects.toMatchObject({ code: 'LOCKED' });
    expect(fs.readFileSync(paths().lockFile, 'utf8')).toBe('garbage');
  });

  it('reports LOCKED when the port is taken and leaves no lock file behind', async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const port = (blocker.address() as net.AddressInfo).port;
    try {
      await expect(acquireInstanceLock(paths(), port, clock)).rejects.toMatchObject({
        code: 'LOCKED',
      });
      expect(fs.existsSync(paths().lockFile)).toBe(false);
    } finally {
      await new Promise<void>((r) => {
        blocker.close(() => {
          r();
        });
      });
    }
  });
});

describe('acquireDriveLock', () => {
  const lockPath = () => nodePath.join(tmp, '_DIT', '.lock');

  it('writes LockInfo and releases it', async () => {
    const lock = await acquireDriveLock(tmp, 'offload', clock, permissive);
    expect(readInfo(lockPath())).toMatchObject({
      pid: process.pid,
      app: 'dit-ingest',
      purpose: 'offload',
      startedAtUtc: '2026-01-01T00:00:00.000Z',
    });
    await lock.release();
    expect(fs.existsSync(lockPath())).toBe(false);
  });

  it('is LOCKED when held by a live process on this host', async () => {
    const lock = await acquireDriveLock(tmp, 'a', clock, permissive);
    await expect(acquireDriveLock(tmp, 'b', clock, permissive)).rejects.toMatchObject({
      code: 'LOCKED',
      details: { foreignHost: false },
    });
    await lock.release();
  });

  it('takes over a same-host dead-pid lock', async () => {
    fs.mkdirSync(nodePath.dirname(lockPath()));
    fs.writeFileSync(lockPath(), JSON.stringify(info({ pid: deadPid() })));
    const lock = await acquireDriveLock(tmp, 'c', clock, permissive);
    expect(readInfo(lockPath()).purpose).toBe('c');
    await lock.release();
  });

  it('never takes over a foreign-host lock (foreignHost=true)', async () => {
    fs.mkdirSync(nodePath.dirname(lockPath()));
    fs.writeFileSync(
      lockPath(),
      JSON.stringify(info({ pid: deadPid(), hostname: 'laptop-b.invalid' })),
    );
    await expect(acquireDriveLock(tmp, 'x', clock, permissive)).rejects.toMatchObject({
      code: 'LOCKED',
      details: { foreignHost: true },
    });
    expect(readInfo(lockPath()).hostname).toBe('laptop-b.invalid');
  });

  it('writes nothing when the guard forbids it', async () => {
    const guard: WriteGuard = {
      assertWritable: (p) => {
        throw new DitError('SOURCE_WRITE_FORBIDDEN', 'no', { path: p });
      },
    };
    await expect(acquireDriveLock(tmp, 'x', clock, guard)).rejects.toMatchObject({
      code: 'SOURCE_WRITE_FORBIDDEN',
    });
    expect(fs.readdirSync(tmp)).toEqual([]);
  });
});
