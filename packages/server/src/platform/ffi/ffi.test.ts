import { execFileSync } from 'node:child_process';
import { randomFillSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isDitError } from '../../errors/index.js';
import { createXxh128, xxh128Hex } from '../../hash/index.js';
import { openPlainReader } from './capabilities.js';
import { loadNativeOs, type UncachedReader } from './index.js';

const MiB = 1024 * 1024;
const isDarwin = process.platform === 'darwin';
const isWin32 = process.platform === 'win32';

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-ffi-'));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeRandom(name: string, size: number): { path: string; data: Uint8Array } {
  const path = nodePath.join(dir, name);
  const data = randomFillSync(new Uint8Array(size));
  fs.writeFileSync(path, data);
  return { path, data };
}

function hashViaReader(reader: UncachedReader, chunk = 8 * MiB): string {
  const buf = new Uint8Array(chunk);
  const h = createXxh128();
  for (let pos = 0; ;) {
    const n = reader.read(buf, pos);
    if (n === 0) break;
    h.update(buf.subarray(0, n));
    pos += n;
  }
  return h.digestHex();
}

function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('expected a throw');
}

function expectDitError(fn: () => unknown, code: string): void {
  const caught = catchError(fn);
  expect(isDitError(caught) && caught.code).toBe(code);
}

/** Node-style system error code, e.g. 'ENOENT'. */
function errorCode(fn: () => unknown): unknown {
  return (catchError(fn) as NodeJS.ErrnoException).code;
}

describe('loadNativeOs', () => {
  it('never throws and is memoized', () => {
    expect(loadNativeOs()).toBe(loadNativeOs());
    expect(Array.isArray(loadNativeOs().capabilities().errors)).toBe(true);
  });

  it('capabilities() returns a copy', () => {
    const caps = loadNativeOs().capabilities();
    caps.errors.push('x');
    expect(loadNativeOs().capabilities().errors).not.toContain('x');
  });
});

/** Behaviour shared by every uncached reader implementation (and the plain fallback). */
describe('UncachedReader contract', () => {
  const openers: [string, (p: string) => UncachedReader][] = [
    ['native', (p) => loadNativeOs().openUncachedReader(p)],
    ['plain fallback', openPlainReader],
  ];

  it.each(openers)('%s: 64 MiB random file hashes the same as fs.readFile', (_name, open) => {
    const { path } = writeRandom('big.bin', 64 * MiB);
    const reader = open(path);
    try {
      expect(hashViaReader(reader)).toBe(xxh128Hex(fs.readFileSync(path)));
    } finally {
      reader.close();
      fs.rmSync(path);
    }
  });

  it.each(openers)('%s: unaligned offsets, final partial sector and EOF', (_name, open) => {
    const size = 5 * 4096 + 1234;
    const { path, data } = writeRandom('odd.bin', size);
    const reader = open(path);
    try {
      const buf = new Uint8Array(10_000);
      expect(reader.read(buf, 4097)).toBe(10_000);
      expect(buf).toEqual(data.subarray(4097, 14_097));

      const tail = new Uint8Array(8192);
      const n = reader.read(tail, size - 100);
      expect(n).toBe(100);
      expect(tail.subarray(0, n)).toEqual(data.subarray(size - 100));

      expect(reader.read(tail, size)).toBe(0);
      expect(reader.read(tail, size + 5000)).toBe(0);
      expect(hashViaReader(reader, 4096 + 7)).toBe(xxh128Hex(data));

      const view = new Uint8Array(new ArrayBuffer(600), 50, 500); // non-zero byteOffset
      expect(reader.read(view, 1)).toBe(500);
      expect(view).toEqual(data.subarray(1, 501));
    } finally {
      reader.close();
    }
    reader.close(); // idempotent
    expectDitError(() => reader.read(new Uint8Array(1), 0), 'INTERNAL');
  });

  it.each(openers)('%s: empty file reads 0', (_name, open) => {
    const path = nodePath.join(dir, 'empty.bin');
    fs.writeFileSync(path, '');
    const reader = open(path);
    expect(reader.read(new Uint8Array(4096), 0)).toBe(0);
    reader.close();
  });

  it.each(openers)('%s: missing file throws ENOENT', (_name, open) => {
    expect(errorCode(() => open(nodePath.join(dir, 'nope.bin')))).toBe('ENOENT');
  });

  it('plain fallback reports cacheBypassed false', () => {
    const { path } = writeRandom('plain.bin', 10);
    const reader = openPlainReader(path);
    expect(reader.cacheBypassed).toBe(false);
    reader.close();
  });
});

describe.runIf(isDarwin || isWin32)('renameNoReplace', () => {
  it('renames onto a free name', () => {
    const { path: from, data } = writeRandom('src-ă ș.part', 1000);
    const to = nodePath.join(dir, 'dst-ă ș.bin');
    loadNativeOs().renameNoReplace(from, to);
    expect(fs.existsSync(from)).toBe(false);
    expect(new Uint8Array(fs.readFileSync(to))).toEqual(data);
  });

  it('throws NAME_COLLISION when the target exists, leaving both files intact', () => {
    const { path: from, data: a } = writeRandom('a.part', 100);
    const { path: to, data: b } = writeRandom('b.bin', 200);
    expectDitError(() => {
      loadNativeOs().renameNoReplace(from, to);
    }, 'NAME_COLLISION');
    expect(new Uint8Array(fs.readFileSync(from))).toEqual(a);
    expect(new Uint8Array(fs.readFileSync(to))).toEqual(b);
  });

  it('throws a system error (not NAME_COLLISION) when the source is missing', () => {
    const caught = catchError(() => {
      loadNativeOs().renameNoReplace(
        nodePath.join(dir, 'missing'),
        nodePath.join(dir, 'free-name'),
      );
    });
    expect(caught).toBeInstanceOf(Error);
    expect(isDitError(caught)).toBe(false);
  });
});

describe.runIf(isDarwin)('renameNoReplaceFallback (exFAT has no RENAME_EXCL)', () => {
  it('renames onto a free name', async () => {
    const { renameNoReplaceFallback } = await import('./darwin.js');
    const { path: from, data } = writeRandom('fb-src.part', 500);
    const to = nodePath.join(dir, 'fb-dst.bin');
    renameNoReplaceFallback(from, to);
    expect(fs.existsSync(from)).toBe(false);
    expect(new Uint8Array(fs.readFileSync(to))).toEqual(data);
  });

  it('throws NAME_COLLISION and leaves both files when the target exists', async () => {
    const { renameNoReplaceFallback } = await import('./darwin.js');
    const { path: from, data: a } = writeRandom('fb-a.part', 100);
    const { path: to, data: b } = writeRandom('fb-b.bin', 200);
    expectDitError(() => {
      renameNoReplaceFallback(from, to);
    }, 'NAME_COLLISION');
    expect(new Uint8Array(fs.readFileSync(from))).toEqual(a);
    expect(new Uint8Array(fs.readFileSync(to))).toEqual(b);
  });
});

describe.runIf(isDarwin)('darwin', () => {
  const nos = loadNativeOs();

  it('capabilities: everything true except preventSleep (caffeinate), no errors', () => {
    expect(nos.capabilities()).toEqual({
      platform: 'darwin',
      nocacheRead: true,
      fullFsync: true,
      renameNoReplace: true,
      hideFile: true,
      preventSleep: false,
      preallocate: true,
      errors: [],
    });
  });

  it('uncached reader bypasses the cache', () => {
    const { path } = writeRandom('nc.bin', 10);
    const reader = nos.openUncachedReader(path);
    expect(reader.cacheBypassed).toBe(true);
    reader.close();
  });

  it('setNoCache works on a writer fd: bytes written through it read back identically uncached', () => {
    const path = nodePath.join(dir, 'written-nocache.bin');
    const data = randomFillSync(new Uint8Array(16 * MiB + 333));
    const fd = fs.openSync(path, 'wx');
    try {
      nos.setNoCache(fd);
      for (let off = 0; off < data.length; off += 4 * MiB) {
        const part = data.subarray(off, off + 4 * MiB);
        expect(fs.writeSync(fd, part, 0, part.length, off)).toBe(part.length);
      }
      nos.fullFsync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const reader = nos.openUncachedReader(path);
    try {
      const back = new Uint8Array(data.length);
      expect(reader.read(back, 0)).toBe(data.length);
      expect(xxh128Hex(back)).toBe(xxh128Hex(data));
    } finally {
      reader.close();
    }
  });

  it('setNoCache / fullFsync throw EBADF on a bad fd', () => {
    const err = catchError(() => {
      nos.setNoCache(987_654);
    }) as NodeJS.ErrnoException;
    expect([err.code, err.syscall]).toEqual(['EBADF', 'fcntl(F_NOCACHE)']);
    expect(
      errorCode(() => {
        nos.fullFsync(987_654);
      }),
    ).toBe('EBADF');
  });

  it('fullFsync succeeds on file and directory fds', () => {
    const { path } = writeRandom('sync.bin', 4096);
    const fd = fs.openSync(path, 'r+');
    const dfd = fs.openSync(dir, 'r');
    try {
      expect(() => {
        nos.fullFsync(fd);
        nos.fullFsync(dfd);
      }).not.toThrow();
    } finally {
      fs.closeSync(fd);
      fs.closeSync(dfd);
    }
  });

  it('preallocate reserves space without changing the logical size', () => {
    const path = nodePath.join(dir, 'prealloc.bin');
    const fd = fs.openSync(path, 'wx');
    try {
      expect(nos.preallocate(fd, 8 * MiB)).toBe(true);
      const st = fs.fstatSync(fd);
      expect(st.size).toBe(0);
      expect(st.blocks * 512).toBeGreaterThanOrEqual(8 * MiB);
      expect(nos.preallocate(fd, 0)).toBe(true);
      expectDitError(() => nos.preallocate(fd, -1), 'INVALID_INPUT');
    } finally {
      fs.closeSync(fd);
    }
    expect(nos.preallocate(987_654, MiB)).toBe(false);
  });

  it('hideFile is a no-op; setPreventSleep throws DEPENDENCY_MISSING', () => {
    const { path } = writeRandom('visible.bin', 1);
    nos.hideFile(path);
    expect(fs.existsSync(path)).toBe(true);
    expectDitError(() => {
      nos.setPreventSleep(true);
    }, 'DEPENDENCY_MISSING');
  });
});

describe.runIf(isWin32)('win32', () => {
  const nos = loadNativeOs();

  it('capabilities: native calls loaded, preallocate unsupported, no errors', () => {
    expect(nos.capabilities()).toEqual({
      platform: 'win32',
      nocacheRead: true,
      fullFsync: true,
      renameNoReplace: true,
      hideFile: true,
      preventSleep: true,
      preallocate: false,
      errors: [],
    });
  });

  it('uncached reader uses FILE_FLAG_NO_BUFFERING', () => {
    const { path } = writeRandom('nb.bin', 10);
    const reader = nos.openUncachedReader(path);
    expect(reader.cacheBypassed).toBe(true);
    reader.close();
  });

  it('reads larger than the 16 MiB scratch buffer are split correctly', () => {
    const { path, data } = writeRandom('split.bin', 20 * MiB + 4321);
    const reader = nos.openUncachedReader(path);
    try {
      const back = new Uint8Array(20 * MiB);
      expect(reader.read(back, 4321)).toBe(20 * MiB);
      expect(xxh128Hex(back)).toBe(xxh128Hex(data.subarray(4321)));
    } finally {
      reader.close();
    }
  });

  it('hideFile sets FILE_ATTRIBUTE_HIDDEN and is idempotent', () => {
    const { path } = writeRandom('hide-me.bin', 1);
    nos.hideFile(path);
    nos.hideFile(path);
    const out = execFileSync('attrib', [path], { encoding: 'utf8' });
    expect(out.slice(0, out.indexOf(path))).toContain('H');
  });

  it('setPreventSleep on/off does not throw', () => {
    expect(() => {
      nos.setPreventSleep(true);
      nos.setPreventSleep(false);
    }).not.toThrow();
  });

  it('setNoCache throws DEPENDENCY_MISSING; fullFsync is a no-op; preallocate is false', () => {
    expectDitError(() => {
      nos.setNoCache(0);
    }, 'DEPENDENCY_MISSING');
    expect(() => {
      nos.fullFsync(0);
    }).not.toThrow();
    expect(nos.preallocate(0, MiB)).toBe(false);
  });
});
