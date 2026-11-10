import { promises as fsp } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { DitError } from '../errors/index.js';
import { loadNativeOs, type NativeOs, type UncachedReader } from '../platform/ffi/index.js';
import type { WriteGuard } from './types.js';

/** 'r' = read-only (the only mode ever used on a source); 'wx' = create exclusively, write-only. */
export type OpenFlags = 'r' | 'wx';

export interface IoStat {
  size: number;
  mtimeMs: number;
  isFile: boolean;
  isDirectory: boolean;
}

export interface IoDirent {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
}

export interface IoHandle {
  readonly path: string;
  /** true when reads (or, for a writer, the pages it writes) bypass the OS page cache. */
  readonly cacheBypassed: boolean;
  /** Fills `buf[0, length)` from `position`; returns bytes read, fewer only at EOF. */
  read(buf: Uint8Array, length: number, position: number): Promise<number>;
  /** Writes all of `buf[0, length)` at `position`. */
  write(buf: Uint8Array, length: number, position: number): Promise<void>;
  /**
   * Flush the file's data to the device (darwin: plain fsync, the durable batch adds one F_FULLFSYNC barrier
   * through `fsyncDir`; win32: FlushFileBuffers).
   */
  sync(): Promise<void>;
  stat(): Promise<IoStat>;
  /** Best effort; true when space was reserved. */
  preallocate(bytes: number): boolean;
  /** Idempotent. */
  close(): Promise<void>;
}

/**
 * Every file-system call the engine makes. Swappable so tests can inject faults (fault-io.ts) and
 * record calls (the G1 source-read-only test).
 */
export interface IoProvider {
  /** 'dot' → temp files are dot-prefixed (macOS); 'hidden-attr' → hidden via the file attribute (Windows). */
  readonly partStyle: 'dot' | 'hidden-attr';
  open(path: string, flags: OpenFlags, opts?: { noCache?: boolean }): Promise<IoHandle>;
  stat(path: string): Promise<IoStat>;
  statfs(path: string): Promise<{ freeBytes: number }>;
  /** Recursive; succeeds when the directory exists. */
  mkdir(path: string): Promise<void>;
  unlink(path: string): Promise<void>;
  utimes(path: string, atimeMs: number, mtimeMs: number): Promise<void>;
  /** Atomic, never replaces: an existing target → DitError NAME_COLLISION. */
  renameNoReplace(from: string, to: string): Promise<void>;
  readdir(path: string): Promise<IoDirent[]>;
  /** Makes renames/creations inside `dir` durable. No-op where directories cannot be flushed (Windows). */
  fsyncDir(dir: string): Promise<void>;
  hideFile(path: string): Promise<void>;
}

function toStat(s: {
  size: number;
  mtimeMs: number;
  isFile(): boolean;
  isDirectory(): boolean;
}): IoStat {
  return { size: s.size, mtimeMs: s.mtimeMs, isFile: s.isFile(), isDirectory: s.isDirectory() };
}

function fileHandleIo(fh: FileHandle, path: string, cacheBypassed: boolean): IoHandle {
  let closed = false;
  return {
    path,
    cacheBypassed,
    async read(buf, length, position) {
      let total = 0;
      while (total < length) {
        const { bytesRead } = await fh.read(buf, total, length - total, position + total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      return total;
    },
    async write(buf, length, position) {
      let total = 0;
      while (total < length) {
        const { bytesWritten } = await fh.write(buf, total, length - total, position + total);
        if (bytesWritten <= 0) throw new DitError('INTERNAL', 'write made no progress', { path });
        total += bytesWritten;
      }
    },
    // darwin: data to the device without a per-file F_FULLFSYNC; the durable batch flushes the device cache.
    sync: () => loadNativeOs().fsyncNoBarrier?.(fh.fd) ?? fh.sync(),
    stat: async () => toStat(await fh.stat()),
    preallocate: (bytes) => {
      try {
        return loadNativeOs().preallocate(fh.fd, bytes);
      } catch {
        return false;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      await fh.close();
    },
  };
}

/** Wraps the synchronous native no-buffering reader (Windows) as an IoHandle. Reads block the calling thread. */
function uncachedReaderIo(reader: UncachedReader, path: string): IoHandle {
  return {
    path,
    cacheBypassed: reader.cacheBypassed,
    read: (buf, length, position) =>
      Promise.resolve().then(() => reader.read(buf.subarray(0, length), position)),
    write: () => Promise.reject(new DitError('INTERNAL', 'write on a read-only handle', { path })),
    sync: () => Promise.resolve(),
    stat: async () => toStat(await fsp.stat(path)),
    preallocate: () => false,
    close: () => {
      reader.close();
      return Promise.resolve();
    },
  };
}

export function errnoCode(e: unknown): string | undefined {
  return typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string'
    ? e.code
    : undefined;
}

/** Real IoProvider over node:fs plus the native OS primitives. */
export function createRealIo(native: NativeOs = loadNativeOs()): IoProvider {
  const platform = native.capabilities().platform;
  return {
    partStyle: platform === 'win32' ? 'hidden-attr' : 'dot',

    async open(path, flags, opts) {
      const noCache = opts?.noCache === true;
      if (flags === 'r' && noCache && platform === 'win32') {
        return uncachedReaderIo(native.openUncachedReader(path), path);
      }
      const fh = await fsp.open(path, flags);
      // win32: the verify read uses FILE_FLAG_NO_BUFFERING, which always reaches the disk whatever the
      // writer cached, so a writer there never makes the verification read come from RAM.
      let bypassed = flags === 'wx' && platform === 'win32';
      if (noCache && platform === 'darwin') {
        try {
          native.setNoCache(fh.fd);
          bypassed = true;
        } catch {
          // cached I/O; the record is marked for cold verification
        }
      }
      return fileHandleIo(fh, path, bypassed);
    },

    stat: async (path) => toStat(await fsp.stat(path)),

    async statfs(path) {
      const s = await fsp.statfs(path);
      return { freeBytes: s.bavail * s.bsize };
    },

    async mkdir(path) {
      await fsp.mkdir(path, { recursive: true });
    },

    unlink: (path) => fsp.unlink(path),

    utimes: (path, atimeMs, mtimeMs) => fsp.utimes(path, atimeMs / 1000, mtimeMs / 1000),

    renameNoReplace(from, to) {
      return Promise.resolve().then(() => {
        native.renameNoReplace(from, to);
      });
    },

    async readdir(path) {
      const entries = await fsp.readdir(path, { withFileTypes: true });
      return entries.map((d) => ({
        name: d.name,
        isFile: d.isFile(),
        isDirectory: d.isDirectory(),
        isSymbolicLink: d.isSymbolicLink(),
      }));
    },

    async fsyncDir(dir) {
      if (platform === 'win32') return; // MoveFileExW(MOVEFILE_WRITE_THROUGH) makes the rename durable
      const fh = await fsp.open(dir, 'r');
      try {
        await fh.sync();
      } catch (e) {
        const code = errnoCode(e);
        if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EBADF') throw e;
      } finally {
        await fh.close();
      }
    },

    hideFile(path) {
      return Promise.resolve().then(() => {
        native.hideFile(path);
      });
    },
  };
}

/**
 * The engine's only view of the file system: every write-capable call (create, mkdir, unlink, utimes,
 * rename, hide) asks the WriteGuard first (G1). Reads are not guarded; sources are only ever opened 'r'.
 */
export function guardIo(io: IoProvider, guard: WriteGuard): IoProvider {
  return {
    partStyle: io.partStyle,
    open(path, flags, opts) {
      if (flags !== 'r') guard.assertWritable(path);
      return io.open(path, flags, opts);
    },
    stat: (p) => io.stat(p),
    statfs: (p) => io.statfs(p),
    mkdir(p) {
      guard.assertWritable(p);
      return io.mkdir(p);
    },
    unlink(p) {
      guard.assertWritable(p);
      return io.unlink(p);
    },
    utimes(p, a, m) {
      guard.assertWritable(p);
      return io.utimes(p, a, m);
    },
    renameNoReplace(from, to) {
      guard.assertWritable(from);
      guard.assertWritable(to);
      return io.renameNoReplace(from, to);
    },
    readdir: (p) => io.readdir(p),
    fsyncDir: (d) => io.fsyncDir(d),
    hideFile(p) {
      guard.assertWritable(p);
      return io.hideFile(p);
    },
  };
}
