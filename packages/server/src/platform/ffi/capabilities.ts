import fs from 'node:fs';
import { createRequire } from 'node:module';
import { constants as osConstants } from 'node:os';
import type * as Koffi from 'koffi';
import { DitError } from '../../errors/index.js';

export type KoffiModule = typeof Koffi;

/** What the native layer can do on this machine. A capability is true when its method works here. */
export interface FfiCapabilities {
  platform: 'darwin' | 'win32' | 'other';
  nocacheRead: boolean;
  fullFsync: boolean;
  renameNoReplace: boolean;
  hideFile: boolean;
  preventSleep: boolean;
  preallocate: boolean;
  errors: string[];
}

export interface NativeOs {
  capabilities(): FfiCapabilities;
  /** Bypass the OS page cache for this fd. Apply to destination WRITER fds too: pages cached by the write would otherwise satisfy the verify read from RAM. */
  setNoCache(fd: number): void;
  /** Flush the fd's data to stable storage (works on directory fds on darwin). */
  fullFsync(fd: number): void;
  /**
   * darwin: plain `fsync(2)` off the main thread — the file's data reaches the device, without the per-file
   * cache-flush barrier of F_FULLFSYNC (the durable batch issues one F_FULLFSYNC for all its files).
   */
  fsyncNoBarrier?: (fd: number) => Promise<void>;
  /** Atomic rename that never replaces an existing target; target exists → DitError NAME_COLLISION. */
  renameNoReplace(from: string, to: string): void;
  hideFile(path: string): void;
  /** Best effort; true when space was reserved. */
  preallocate(fd: number, bytes: number): boolean;
  openUncachedReader(path: string): UncachedReader;
  setPreventSleep(on: boolean): void;
}

export interface UncachedReader {
  /** false → the read may be served from the OS cache; callers mark the file for cold verification. */
  readonly cacheBypassed: boolean;
  /** Fills `buffer` from `position`; returns bytes read, fewer than `buffer.byteLength` only at EOF (0 at/after EOF). Sync: run in a worker. */
  read(buffer: Uint8Array, position: number): number;
  /** Idempotent. */
  close(): void;
}

/** Fresh all-false capability record. */
export function noCapabilities(platform: FfiCapabilities['platform']): FfiCapabilities {
  return {
    platform,
    nocacheRead: false,
    fullFsync: false,
    renameNoReplace: false,
    hideFile: false,
    preventSleep: false,
    preallocate: false,
    errors: [],
  };
}

export function dependencyMissing(what: string, cause?: unknown): DitError {
  return new DitError(
    'DEPENDENCY_MISSING',
    `native OS call unavailable: ${what}`,
    { what, platform: process.platform },
    cause === undefined ? undefined : { cause },
  );
}

/** A value resolved on first use; a failure is remembered, reported once in `errors`, and rethrown as DEPENDENCY_MISSING. */
export interface Lazy<T> {
  get(): T;
  available(): boolean;
}

type LazyState<T> = { ok: true; value: T } | { ok: false; error: DitError };

export function lazy<T>(what: string, load: () => T, errors: string[]): Lazy<T> {
  let state: LazyState<T> | undefined;
  const resolve = (): LazyState<T> => {
    if (state) return state;
    try {
      state = { ok: true, value: load() };
    } catch (e) {
      const cause = e instanceof DitError && e.code === 'DEPENDENCY_MISSING' ? e.cause : e;
      const message = cause instanceof Error ? cause.message : String(cause);
      errors.push(`${what}: ${message}`);
      state = { ok: false, error: dependencyMissing(what, cause) };
    }
    return state;
  };
  return {
    get(): T {
      const s = resolve();
      if (!s.ok) throw s.error;
      return s.value;
    },
    available(): boolean {
      return resolve().ok;
    },
  };
}

/** koffi itself, required on first use so a missing prebuild never breaks module import. */
export function lazyKoffi(errors: string[]): Lazy<KoffiModule> {
  return lazy('koffi', () => createRequire(import.meta.url)('koffi') as KoffiModule, errors);
}

const ERRNO_NAMES = new Map<number, string>(
  Object.entries(osConstants.errno).map(([name, value]) => [value, name]),
);

/** Node-style system error (`code`, `errno`, `syscall`, `path`, `dest`) for a failed POSIX call. */
export function errnoError(
  syscall: string,
  errno: number,
  path?: string,
  dest?: string,
): NodeJS.ErrnoException {
  const code = ERRNO_NAMES.get(errno) ?? `ERRNO_${String(errno)}`;
  const where =
    path === undefined ? '' : dest === undefined ? ` '${path}'` : ` '${path}' -> '${dest}'`;
  const err: NodeJS.ErrnoException = new Error(
    `${code}: ${syscall} failed (errno ${String(errno)})${where}`,
  );
  err.code = code;
  err.errno = errno;
  err.syscall = syscall;
  if (path !== undefined) err.path = path;
  if (dest !== undefined) (err as NodeJS.ErrnoException & { dest: string }).dest = dest;
  return err;
}

/** Throws INVALID_INPUT unless `n` is a non-negative safe integer. */
export function assertByteCount(name: string, n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new DitError('INVALID_INPUT', `${name} must be a non-negative integer`, { [name]: n });
  }
}

/** Reader over an already-open fd using plain positional reads; owns and closes the fd. */
export function fdReader(fd: number, cacheBypassed: boolean): UncachedReader {
  let open = true;
  return {
    cacheBypassed,
    read(buffer: Uint8Array, position: number): number {
      if (!open) throw new DitError('INTERNAL', 'read on a closed reader');
      assertByteCount('position', position);
      let total = 0;
      while (total < buffer.byteLength) {
        const n = fs.readSync(fd, buffer, total, buffer.byteLength - total, position + total);
        if (n === 0) break;
        total += n;
      }
      return total;
    },
    close(): void {
      if (!open) return;
      open = false;
      fs.closeSync(fd);
    },
  };
}

/** Fallback reader: plain cached reads, `cacheBypassed: false`. */
export function openPlainReader(path: string): UncachedReader {
  return fdReader(fs.openSync(path, 'r'), false);
}
