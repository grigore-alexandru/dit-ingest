import fs from 'node:fs';
import { DitError } from '../../errors/index.js';
import {
  assertByteCount,
  dependencyMissing,
  errnoError,
  fdReader,
  lazy,
  lazyKoffi,
  noCapabilities,
  type FfiCapabilities,
  type NativeOs,
  type UncachedReader,
} from './capabilities.js';

// <sys/fcntl.h>
const F_PREALLOCATE = 42;
const F_NOCACHE = 48;
const F_FULLFSYNC = 51;
const F_ALLOCATEALL = 0x4;
const F_PEOFPOSMODE = 3;
// <stdio.h>
const RENAME_EXCL = 0x4;
const EEXIST = 17;
const ENOTSUP = 45;

/**
 * Fallback for volumes whose filesystem lacks RENAME_EXCL (exFAT, FAT32 on macOS answer ENOTSUP):
 * refuse an existing target explicitly, then do a plain rename. The engine holds the destination
 * lock and writes under unique temp names, so the check-then-rename window is not contended.
 */
export function renameNoReplaceFallback(from: string, to: string): void {
  let taken = true;
  try {
    fs.lstatSync(to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    taken = false;
  }
  if (taken) throw new DitError('NAME_COLLISION', 'rename target already exists', { from, to });
  fs.renameSync(from, to);
}

/** `int fcntl(int fd, int cmd, ...)`: variadic, so extra args are passed as (type, value) pairs. */
type Fcntl = (fd: number, cmd: number, ...typeAndValue: unknown[]) => number;
type RenamexNp = (from: string, to: string, flags: number) => number;
interface Fsync {
  async(fd: number, cb: (err: unknown, res: number) => void): void;
}

export function createDarwinOs(): NativeOs {
  const errors: string[] = [];
  const koffi = lazyKoffi(errors);
  const libSystem = lazy('libSystem.B.dylib', () => koffi.get().load('libSystem.B.dylib'), errors);
  // fcntl is variadic: on darwin-arm64 variadic args travel on the stack, so it MUST be declared with '...'.
  const fcntl = lazy(
    'fcntl',
    () => libSystem.get().func('int fcntl(int fd, int cmd, ...)') as Fcntl,
    errors,
  );
  const renamexNp = lazy(
    'renamex_np',
    () =>
      libSystem
        .get()
        .func('int renamex_np(const char *from, const char *to, unsigned int flags)') as RenamexNp,
    errors,
  );
  const fsync = lazy('fsync', () => libSystem.get().func('int fsync(int fd)') as Fsync, errors);
  const fstorePtr = lazy(
    'fstore_t',
    () =>
      koffi.get().pointer(
        koffi.get().struct({
          fst_flags: 'uint32_t',
          fst_posmode: 'int',
          fst_offset: 'int64_t',
          fst_length: 'int64_t',
          fst_bytesalloc: 'int64_t',
        }),
      ),
    errors,
  );

  const errno = (): number => koffi.get().errno();

  const setNoCache = (fd: number): void => {
    if (fcntl.get()(fd, F_NOCACHE, 'int', 1) === -1) throw errnoError('fcntl(F_NOCACHE)', errno());
  };

  return {
    capabilities(): FfiCapabilities {
      const hasFcntl = fcntl.available();
      const caps: FfiCapabilities = {
        ...noCapabilities('darwin'),
        nocacheRead: hasFcntl,
        fullFsync: hasFcntl,
        renameNoReplace: renamexNp.available(),
        hideFile: true, // no-op: dot-prefixed names are used instead
        preventSleep: false, // handled by `caffeinate` in devices
        preallocate: hasFcntl && fstorePtr.available(),
      };
      return { ...caps, errors: [...errors] };
    },

    setNoCache,

    fullFsync(fd: number): void {
      if (fcntl.get()(fd, F_FULLFSYNC) === -1) throw errnoError('fcntl(F_FULLFSYNC)', errno());
    },

    fsyncNoBarrier(fd: number): Promise<void> {
      return new Promise((resolve, reject) => {
        fsync.get().async(fd, (err, res) => {
          if (err !== null && err !== undefined)
            reject(err instanceof Error ? err : new Error('fsync failed'));
          else if (res === -1) reject(errnoError('fsync', errno()));
          else resolve();
        });
      });
    },

    renameNoReplace(from: string, to: string): void {
      if (renamexNp.get()(from, to, RENAME_EXCL) === 0) return;
      const code = errno();
      if (code === EEXIST) {
        throw new DitError('NAME_COLLISION', 'rename target already exists', { from, to });
      }
      if (code === ENOTSUP) {
        renameNoReplaceFallback(from, to);
        return;
      }
      throw errnoError('renamex_np', code, from, to);
    },

    hideFile(): void {
      // macOS hides dot-prefixed names; nothing to do.
    },

    preallocate(fd: number, bytes: number): boolean {
      assertByteCount('bytes', bytes);
      if (bytes === 0) return true;
      if (!fcntl.available() || !fstorePtr.available()) return false;
      const fstore = {
        fst_flags: F_ALLOCATEALL,
        fst_posmode: F_PEOFPOSMODE,
        fst_offset: 0,
        fst_length: bytes,
        fst_bytesalloc: 0,
      };
      return fcntl.get()(fd, F_PREALLOCATE, fstorePtr.get(), fstore) !== -1;
    },

    openUncachedReader(path: string): UncachedReader {
      const fd = fs.openSync(path, 'r');
      let bypassed = false;
      try {
        setNoCache(fd);
        bypassed = true;
      } catch {
        // fall back to a cached read; the caller marks the file for cold verification
      }
      return fdReader(fd, bypassed);
    },

    setPreventSleep(): void {
      throw dependencyMissing('setPreventSleep on darwin (use caffeinate)');
    },
  };
}
