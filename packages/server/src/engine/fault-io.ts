import nodePath from 'node:path';
import type { IoDirent, IoHandle, IoProvider, IoStat, OpenFlags } from './io.js';

/** Exact path or anything below it (string), a RegExp, or a predicate. */
export type PathMatch = string | RegExp | ((path: string) => boolean);

export type Fault =
  /** Reads covering file offset `offset` fail with EIO, `times` times (default: forever). */
  | { kind: 'eio-read'; match: PathMatch; offset: number; times?: number }
  /** Writes fail with ENOSPC once more than `afterBytes` were written under `match` in total. */
  | { kind: 'enospc'; match: PathMatch; afterBytes: number }
  /** The byte at file offset `offset` is written with one bit flipped, `times` times (default 1). */
  | { kind: 'bit-flip'; match: PathMatch; offset: number; times?: number }
  /** Reads and writes under `match` are throttled to `bytesPerSec`. */
  | { kind: 'slow'; match: PathMatch; bytesPerSec: number }
  /** From the `fromRead`-th read call on a file (1-based) on, reads return different bytes. */
  | { kind: 'unstable-source'; match: PathMatch; fromRead: number }
  /** After `afterReads` read calls on a file, its next `times` stats (default 1) report a newer mtime. */
  | { kind: 'stat-change'; match: PathMatch; afterReads: number; times?: number }
  /** After `afterBytes` (default 0) bytes moved under `match`, everything below it disappears. */
  | { kind: 'vanish'; match: PathMatch; afterBytes?: number };

interface FaultState {
  fault: Fault;
  hits: number;
  bytes: number;
}

function sysError(code: string, syscall: string, path: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`${code}: ${syscall} '${path}' (injected)`);
  err.code = code;
  err.syscall = syscall;
  err.path = path;
  return err;
}

export function matches(m: PathMatch, path: string): boolean {
  if (typeof m === 'string')
    return path === m || path.startsWith(m.endsWith(nodePath.sep) ? m : m + nodePath.sep);
  if (m instanceof RegExp) return m.test(path);
  return m(path);
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * IoProvider decorator for tests: injects EIO at a byte offset, ENOSPC after N bytes, bit flips in written
 * data, slow devices, unstable sources, mtime changes and disappearing sources/destinations.
 */
export class FaultInjectingIo implements IoProvider {
  readonly partStyle: IoProvider['partStyle'];
  private faults: FaultState[] = [];
  private readonly vanished: PathMatch[] = [];
  private readonly readCounts = new Map<string, number>();

  private readonly inner: IoProvider;

  constructor(inner: IoProvider) {
    this.inner = inner;
    this.partStyle = inner.partStyle;
  }

  add(fault: Fault): this {
    this.faults.push({ fault, hits: 0, bytes: 0 });
    return this;
  }

  /** Removes faults of `kind` (all faults when omitted). */
  clear(kind?: Fault['kind']): void {
    this.faults = kind === undefined ? [] : this.faults.filter((f) => f.fault.kind !== kind);
  }

  vanish(match: PathMatch): void {
    this.vanished.push(match);
  }

  /** Everything that vanished comes back (and `vanish` faults are removed). */
  reappear(): void {
    this.vanished.length = 0;
    this.clear('vanish');
  }

  isVanished(path: string): boolean {
    return this.vanished.some((m) => matches(m, path));
  }

  private of<K extends Fault['kind']>(
    kind: K,
    path: string,
  ): (FaultState & { fault: Extract<Fault, { kind: K }> })[] {
    return this.faults.filter(
      (f): f is FaultState & { fault: Extract<Fault, { kind: K }> } =>
        f.fault.kind === kind && matches(f.fault.match, path),
    );
  }

  private checkGone(path: string, syscall: string, code = 'ENOENT'): void {
    if (this.isVanished(path)) throw sysError(code, syscall, path);
  }

  /** Counts moved bytes for `vanish` faults; throws once the threshold is crossed. */
  private countMoved(path: string, bytes: number, syscall: string): void {
    for (const f of this.of('vanish', path)) {
      f.bytes += bytes;
      if (f.bytes > (f.fault.afterBytes ?? 0) && !this.vanished.includes(f.fault.match)) {
        this.vanished.push(f.fault.match);
      }
    }
    this.checkGone(path, syscall, 'EIO');
  }

  private async throttle(path: string, bytes: number): Promise<void> {
    for (const f of this.of('slow', path)) await sleep((bytes / f.fault.bytesPerSec) * 1000);
  }

  private statFault(path: string, s: IoStat): IoStat {
    const reads = this.readCounts.get(path) ?? 0;
    for (const f of this.of('stat-change', path)) {
      if (reads >= f.fault.afterReads && f.hits < (f.fault.times ?? 1)) {
        f.hits++;
        return { ...s, mtimeMs: s.mtimeMs + 1000 };
      }
    }
    return s;
  }

  async open(path: string, flags: OpenFlags, opts?: { noCache?: boolean }): Promise<IoHandle> {
    this.checkGone(path, 'open');
    const h = await this.inner.open(path, flags, opts);
    return this.wrap(h);
  }

  private wrap(h: IoHandle): IoHandle {
    const path = h.path;
    return {
      path,
      cacheBypassed: h.cacheBypassed,
      read: async (buf, length, position) => {
        this.checkGone(path, 'read', 'EIO');
        const count = (this.readCounts.get(path) ?? 0) + 1;
        this.readCounts.set(path, count);
        for (const f of this.of('eio-read', path)) {
          const covers = f.fault.offset >= position && f.fault.offset < position + length;
          if (covers && f.hits < (f.fault.times ?? Infinity)) {
            f.hits++;
            throw sysError('EIO', 'read', path);
          }
        }
        await this.throttle(path, length);
        const n = await h.read(buf, length, position);
        this.countMoved(path, n, 'read');
        for (const f of this.of('unstable-source', path)) {
          if (count >= f.fault.fromRead && n > 0) buf[0] = (buf[0] ?? 0) ^ 0xff;
        }
        return n;
      },
      write: async (buf, length, position) => {
        this.checkGone(path, 'write', 'EIO');
        for (const f of this.of('enospc', path)) {
          if (f.bytes + length > f.fault.afterBytes) throw sysError('ENOSPC', 'write', path);
          f.bytes += length;
        }
        let data = buf;
        for (const f of this.of('bit-flip', path)) {
          const at = f.fault.offset - position;
          if (at >= 0 && at < length && f.hits < (f.fault.times ?? 1)) {
            f.hits++;
            data = Uint8Array.from(data.subarray(0, length)); // never mutate the caller's (shared) buffer
            data[at] = (data[at] ?? 0) ^ 0x01;
          }
        }
        await this.throttle(path, length);
        this.countMoved(path, length, 'write');
        await h.write(data, length, position);
      },
      sync: async () => {
        this.checkGone(path, 'fsync', 'EIO');
        await h.sync();
      },
      stat: async () => {
        this.checkGone(path, 'fstat', 'EIO');
        return this.statFault(path, await h.stat());
      },
      preallocate: (bytes) => h.preallocate(bytes),
      close: () => h.close(),
    };
  }

  async stat(path: string): Promise<IoStat> {
    this.checkGone(path, 'stat');
    return this.statFault(path, await this.inner.stat(path));
  }

  async statfs(path: string): Promise<{ freeBytes: number }> {
    this.checkGone(path, 'statfs');
    return this.inner.statfs(path);
  }

  async mkdir(path: string): Promise<void> {
    this.checkGone(path, 'mkdir');
    await this.inner.mkdir(path);
  }

  async unlink(path: string): Promise<void> {
    this.checkGone(path, 'unlink');
    await this.inner.unlink(path);
  }

  async utimes(path: string, atimeMs: number, mtimeMs: number): Promise<void> {
    this.checkGone(path, 'utimes');
    await this.inner.utimes(path, atimeMs, mtimeMs);
  }

  async renameNoReplace(from: string, to: string): Promise<void> {
    this.checkGone(from, 'rename');
    this.checkGone(to, 'rename');
    await this.inner.renameNoReplace(from, to);
  }

  async readdir(path: string): Promise<IoDirent[]> {
    this.checkGone(path, 'scandir');
    return this.inner.readdir(path);
  }

  async fsyncDir(dir: string): Promise<void> {
    this.checkGone(dir, 'fsync', 'EIO');
    await this.inner.fsyncDir(dir);
  }

  async hideFile(path: string): Promise<void> {
    this.checkGone(path, 'hide');
    await this.inner.hideFile(path);
  }
}
