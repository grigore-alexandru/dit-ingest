import fs from 'node:fs';
import nodePath from 'node:path';
import { DitError } from '../../errors/index.js';
import {
  assertByteCount,
  dependencyMissing,
  lazy,
  lazyKoffi,
  type Lazy,
  noCapabilities,
  openPlainReader,
  type FfiCapabilities,
  type NativeOs,
  type UncachedReader,
} from './capabilities.js';

const GENERIC_READ = 0x80000000;
const FILE_SHARE_READ = 0x1;
const OPEN_EXISTING = 3;
const FILE_FLAG_NO_BUFFERING = 0x20000000;
const FILE_FLAG_SEQUENTIAL_SCAN = 0x08000000;
const INVALID_HANDLE_VALUE = -1;
const MOVEFILE_WRITE_THROUGH = 0x8;
const FILE_ATTRIBUTE_HIDDEN = 0x2;
const INVALID_FILE_ATTRIBUTES = 0xffffffff;
const MEM_COMMIT_RESERVE = 0x3000;
const PAGE_READWRITE = 0x4;
const MEM_RELEASE = 0x8000;
const ES_CONTINUOUS = 0x80000000;
const ES_SYSTEM_REQUIRED = 0x1;
const ERROR_FILE_EXISTS = 80;
const ERROR_ALREADY_EXISTS = 183;
const ERROR_HANDLE_EOF = 38;
const DEFAULT_SECTOR = 4096;
/** Largest aligned scratch buffer; bigger caller reads are split into several ReadFile calls. */
const MAX_SCRATCH = 16 * 1024 * 1024;

// HANDLE is passed as intptr_t (same ABI as a pointer) so INVALID_HANDLE_VALUE compares as -1.
// Win32 BOOL is a 4-byte int, so it is declared `int`.
interface Kernel32 {
  CreateFileW(
    name: string,
    access: number,
    share: number,
    sa: null,
    disp: number,
    flags: number,
    tmpl: number,
  ): number;
  ReadFile(h: number, buf: unknown, len: number, read: [number], ov: Overlapped): number;
  CloseHandle(h: number): number;
  MoveFileExW(from: string, to: string, flags: number): number;
  GetFileAttributesW(name: string): number;
  SetFileAttributesW(name: string, attrs: number): number;
  GetDiskFreeSpaceW(
    root: string,
    spc: [number],
    bps: [number],
    free: [number],
    total: [number],
  ): number;
  VirtualAlloc(addr: null, size: number, type: number, protect: number): unknown;
  VirtualFree(addr: unknown, size: number, type: number): number;
  SetThreadExecutionState(flags: number): number;
  GetLastError(): number;
}

interface Overlapped {
  Internal: number;
  InternalHigh: number;
  Offset: number;
  OffsetHigh: number;
  hEvent: null;
}

/** Win32 error code → Error with `code: 'WIN32_<n>'`, `errno`, `syscall`, `path`. */
function win32Error(
  syscall: string,
  code: number,
  path?: string,
  dest?: string,
): NodeJS.ErrnoException {
  const where =
    path === undefined ? '' : dest === undefined ? ` '${path}'` : ` '${path}' -> '${dest}'`;
  const err: NodeJS.ErrnoException = new Error(
    `${syscall} failed (Win32 error ${String(code)})${where}`,
  );
  err.code = `WIN32_${String(code)}`;
  err.errno = code;
  err.syscall = syscall;
  if (path !== undefined) err.path = path;
  if (dest !== undefined) (err as NodeJS.ErrnoException & { dest: string }).dest = dest;
  return err;
}

/** Absolute `\\?\`-prefixed path so long paths work with the W APIs. */
function longPath(p: string): string {
  return nodePath.win32.toNamespacedPath(nodePath.win32.resolve(p));
}

function roundUp(n: number, multiple: number): number {
  return Math.ceil(n / multiple) * multiple;
}

export function createWin32Os(): NativeOs {
  const errors: string[] = [];
  const koffi = lazyKoffi(errors);
  const k32lib = lazy('kernel32.dll', () => koffi.get().load('kernel32.dll'), errors);
  const fn = <K extends keyof Kernel32>(name: K, proto: string) =>
    lazy(name, () => k32lib.get().func(proto) as Kernel32[K], errors);

  const overlappedPtr = lazy(
    'OVERLAPPED',
    () =>
      koffi.get().pointer(
        koffi.get().struct({
          Internal: 'uintptr_t',
          InternalHigh: 'uintptr_t',
          Offset: 'uint32_t',
          OffsetHigh: 'uint32_t',
          hEvent: 'void *',
        }),
      ),
    errors,
  );
  const k: { [P in keyof Kernel32]: Lazy<Kernel32[P]> } = {
    CreateFileW: fn(
      'CreateFileW',
      'intptr_t __stdcall CreateFileW(const char16_t *name, uint32_t access, uint32_t share, void *sa, uint32_t disp, uint32_t flags, intptr_t tmpl)',
    ),
    ReadFile: lazy(
      'ReadFile',
      () =>
        k32lib
          .get()
          .func('__stdcall', 'ReadFile', 'int', [
            'intptr_t',
            'void *',
            'uint32_t',
            koffi.get().out(koffi.get().pointer('uint32_t')),
            overlappedPtr.get(),
          ]) as Kernel32['ReadFile'],
      errors,
    ),
    CloseHandle: fn('CloseHandle', 'int __stdcall CloseHandle(intptr_t h)'),
    MoveFileExW: fn(
      'MoveFileExW',
      'int __stdcall MoveFileExW(const char16_t *from, const char16_t *to, uint32_t flags)',
    ),
    GetFileAttributesW: fn(
      'GetFileAttributesW',
      'uint32_t __stdcall GetFileAttributesW(const char16_t *name)',
    ),
    SetFileAttributesW: fn(
      'SetFileAttributesW',
      'int __stdcall SetFileAttributesW(const char16_t *name, uint32_t attrs)',
    ),
    GetDiskFreeSpaceW: fn(
      'GetDiskFreeSpaceW',
      'int __stdcall GetDiskFreeSpaceW(const char16_t *root, _Out_ uint32_t *spc, _Out_ uint32_t *bps, _Out_ uint32_t *free, _Out_ uint32_t *total)',
    ),
    VirtualAlloc: fn(
      'VirtualAlloc',
      'void * __stdcall VirtualAlloc(void *addr, size_t size, uint32_t type, uint32_t protect)',
    ),
    VirtualFree: fn(
      'VirtualFree',
      'int __stdcall VirtualFree(void *addr, size_t size, uint32_t type)',
    ),
    SetThreadExecutionState: fn(
      'SetThreadExecutionState',
      'uint32_t __stdcall SetThreadExecutionState(uint32_t flags)',
    ),
    GetLastError: fn('GetLastError', 'uint32_t __stdcall GetLastError()'),
  };
  /** Best effort: koffi does not guarantee the thread's last-error survives until this call. */
  const lastError = (): number => (k.GetLastError.available() ? k.GetLastError.get()() : 0);
  const uncachedSymbols = [
    k.CreateFileW,
    k.ReadFile,
    k.CloseHandle,
    k.VirtualAlloc,
    k.VirtualFree,
    k.GetDiskFreeSpaceW,
  ] as const;
  const canReadUncached = (): boolean =>
    uncachedSymbols.map((s) => s.available()).every(Boolean) && k.GetLastError.available();

  const call = <K extends keyof Kernel32>(name: K): Kernel32[K] => k[name].get();

  function sectorSize(path: string): number {
    const root = nodePath.win32.parse(nodePath.win32.resolve(path)).root;
    const spc: [number] = [0];
    const bps: [number] = [0];
    const free: [number] = [0];
    const total: [number] = [0];
    if (call('GetDiskFreeSpaceW')(root, spc, bps, free, total) === 0) return DEFAULT_SECTOR;
    const s = bps[0];
    return s > 0 && (s & (s - 1)) === 0 ? s : DEFAULT_SECTOR;
  }

  function openNoBuffering(path: string): UncachedReader {
    const size = fs.statSync(path).size; // also surfaces ENOENT/EACCES as normal Node errors
    const sector = sectorSize(path);
    const handle = call('CreateFileW')(
      longPath(path),
      GENERIC_READ,
      FILE_SHARE_READ,
      null,
      OPEN_EXISTING,
      FILE_FLAG_NO_BUFFERING | FILE_FLAG_SEQUENTIAL_SCAN,
      0,
    );
    if (handle === INVALID_HANDLE_VALUE) throw win32Error('CreateFileW', lastError(), path);

    let scratch: unknown = null;
    let scratchView: Uint8Array | null = null;
    let open = true;

    const ensureScratch = (want: number): Uint8Array => {
      if (scratchView && scratchView.byteLength >= want) return scratchView;
      if (scratch !== null) call('VirtualFree')(scratch, 0, MEM_RELEASE);
      scratch = null;
      scratchView = null;
      const ptr = call('VirtualAlloc')(null, want, MEM_COMMIT_RESERVE, PAGE_READWRITE);
      if (ptr === null) throw win32Error('VirtualAlloc', lastError());
      scratch = ptr;
      scratchView = new Uint8Array(koffi.get().view(ptr, want));
      return scratchView;
    };

    /** One sector-aligned ReadFile at `alignedPos` into the scratch buffer; returns bytes read (short at EOF). */
    const readAligned = (alignedPos: number, length: number, view: Uint8Array): number => {
      const got: [number] = [0];
      const ov: Overlapped = {
        Internal: 0,
        InternalHigh: 0,
        Offset: alignedPos % 2 ** 32,
        OffsetHigh: Math.floor(alignedPos / 2 ** 32),
        hEvent: null,
      };
      if (call('ReadFile')(handle, scratch, length, got, ov) === 0) {
        const code = lastError();
        if (code === ERROR_HANDLE_EOF) return 0;
        throw win32Error('ReadFile', code, path);
      }
      return Math.min(got[0], view.byteLength);
    };

    return {
      cacheBypassed: true,
      read(buffer: Uint8Array, position: number): number {
        if (!open) throw new DitError('INTERNAL', 'read on a closed reader');
        assertByteCount('position', position);
        let total = 0;
        while (total < buffer.byteLength) {
          const pos = position + total;
          if (pos >= size) break; // never issue a read at/after EOF (last-error is best effort)
          const alignedPos = pos - (pos % sector);
          const skip = pos - alignedPos;
          const length = Math.min(roundUp(skip + buffer.byteLength - total, sector), MAX_SCRATCH);
          const view = ensureScratch(length);
          const n = readAligned(alignedPos, length, view);
          if (n <= skip) break;
          const take = Math.min(n - skip, buffer.byteLength - total);
          buffer.set(view.subarray(skip, skip + take), total);
          total += take;
          if (n < length) break; // short read: EOF
        }
        return total;
      },
      close(): void {
        if (!open) return;
        open = false;
        if (scratch !== null) call('VirtualFree')(scratch, 0, MEM_RELEASE);
        scratch = null;
        scratchView = null;
        call('CloseHandle')(handle);
      },
    };
  }

  return {
    capabilities(): FfiCapabilities {
      const caps: FfiCapabilities = {
        ...noCapabilities('win32'),
        nocacheRead: canReadUncached(),
        fullFsync: true, // no-op: Node's fs.fsync already calls FlushFileBuffers
        renameNoReplace: k.MoveFileExW.available(),
        hideFile: k.GetFileAttributesW.available() && k.SetFileAttributesW.available(),
        preventSleep: k.SetThreadExecutionState.available(),
        preallocate: false,
      };
      return { ...caps, errors: [...errors] };
    },

    setNoCache(): void {
      // Windows cannot switch an open handle to no-buffering; it must be requested at open time.
      throw dependencyMissing('setNoCache on win32 (open with FILE_FLAG_NO_BUFFERING instead)');
    },

    fullFsync(): void {
      // no-op on win32: fs.fsync maps to FlushFileBuffers
    },

    renameNoReplace(from: string, to: string): void {
      // No MOVEFILE_REPLACE_EXISTING → fails if `to` exists.
      if (call('MoveFileExW')(longPath(from), longPath(to), MOVEFILE_WRITE_THROUGH) !== 0) return;
      const code = lastError();
      // Last-error is best effort, so an existing target is also detected directly.
      if (code === ERROR_ALREADY_EXISTS || code === ERROR_FILE_EXISTS || fs.existsSync(to)) {
        throw new DitError('NAME_COLLISION', 'rename target already exists', { from, to });
      }
      throw win32Error('MoveFileExW', code, from, to);
    },

    hideFile(path: string): void {
      const name = longPath(path);
      const attrs = call('GetFileAttributesW')(name);
      if (attrs === INVALID_FILE_ATTRIBUTES)
        throw win32Error('GetFileAttributesW', lastError(), path);
      if ((attrs & FILE_ATTRIBUTE_HIDDEN) !== 0) return;
      if (call('SetFileAttributesW')(name, (attrs | FILE_ATTRIBUTE_HIDDEN) >>> 0) === 0) {
        throw win32Error('SetFileAttributesW', lastError(), path);
      }
    },

    preallocate(_fd: number, bytes: number): boolean {
      assertByteCount('bytes', bytes);
      return false;
    },

    openUncachedReader(path: string): UncachedReader {
      if (!canReadUncached()) return openPlainReader(path);
      try {
        return openNoBuffering(path);
      } catch (e) {
        if (e instanceof DitError) throw e;
        // Some volumes (e.g. network shares) reject no-buffering: fall back to a cached read.
        // A missing/unreadable file rethrows from fs.openSync with its normal Node error.
        return openPlainReader(path);
      }
    },

    setPreventSleep(on: boolean): void {
      // Per-thread state: call on the long-lived main thread, never from a koffi async pool thread.
      const flags = on ? ES_CONTINUOUS | ES_SYSTEM_REQUIRED : ES_CONTINUOUS;
      if (call('SetThreadExecutionState')(flags >>> 0) === 0) {
        throw win32Error('SetThreadExecutionState', lastError());
      }
    },
  };
}
