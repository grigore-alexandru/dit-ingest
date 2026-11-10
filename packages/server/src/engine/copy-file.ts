import nodePath from 'node:path';
import type { Clock } from '../clock/index.js';
import { DitError } from '../errors/index.js';
import {
  AbortedError,
  classifyDestinationError,
  classifySourceError,
  isJobLevel,
  throwIfAborted,
} from './errors.js';
import type { HashPool, SlotPool } from './hash-pool.js';
import type { IoHandle, IoProvider, IoStat } from './io.js';
import type { Journal } from './journal.js';
import { newPartName } from './names.js';

export interface CopyTuning {
  blockSize: number;
  readRetryDelaysMs: readonly number[];
  fallbackBlockSizes: readonly number[];
}

export interface CopyContext {
  /** Guarded IoProvider (every write asks the WriteGuard). */
  io: IoProvider;
  hashes: HashPool;
  slots: SlotPool;
  tuning: CopyTuning;
  clock: Clock;
  signal: AbortSignal;
  journal: Journal;
  jobId: string;
  /** Live temp files, so an interruption can clean them up later. */
  parts: Set<string>;
  onBytes(target: PartTarget, bytes: number, writeMs: number): void;
}

export interface CopySource {
  absPath: string;
  /** Root of the source volume/folder; its disappearance means the card was removed. */
  root: string | null;
  /** First attempt only: the frozen plan's view of the file (G10). */
  expected: { sizeBytes: number; mtimeMs: number } | null;
}

export interface PartTarget {
  itemId: string;
  destinationId: string;
  destRoot: string;
  finalAbs: string;
}

export interface WrittenPart {
  target: PartTarget;
  partAbs: string;
  /** Writer fd bypassed the page cache (so the verify read really reads the disk). */
  writerBypassed: boolean;
}

export interface CopyOutcome {
  xxh128: string;
  sizeBytes: number;
  mtimeMs: number;
  written: WrittenPart[];
  /** Per-file failures on individual destinations (job-level problems are thrown instead). */
  failed: { target: PartTarget; error: DitError }[];
}

interface OpenPart {
  target: PartTarget;
  partAbs: string;
  handle: IoHandle;
  error: DitError | undefined;
  writeMs: number;
}

const sameStat = (a: IoStat, b: { sizeBytes: number; mtimeMs: number }): boolean =>
  a.size === b.sizeBytes && Math.abs(a.mtimeMs - b.mtimeMs) < 1;

export async function removePart(
  ctx: Pick<CopyContext, 'io' | 'journal' | 'jobId' | 'parts'>,
  partAbs: string,
): Promise<boolean> {
  try {
    await ctx.io.unlink(partAbs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') return false;
  }
  ctx.parts.delete(partAbs);
  ctx.journal.append({ t: 'part-removed', jobId: ctx.jobId, part: partAbs });
  return true;
}

async function createPart(
  ctx: CopyContext,
  target: PartTarget,
  sizeBytes: number,
): Promise<OpenPart> {
  const dir = nodePath.dirname(target.finalAbs);
  try {
    await ctx.io.stat(target.destRoot);
    await ctx.io.mkdir(dir);
    const { freeBytes } = await ctx.io.statfs(dir);
    if (freeBytes < sizeBytes) {
      throw new DitError('NO_SPACE', 'not enough free space for the next file', {
        destinationId: target.destinationId,
        needed: sizeBytes,
        freeBytes,
      });
    }
  } catch (e) {
    throw await classifyDestinationError(ctx.io, e, target.destinationId, target.destRoot);
  }
  const partAbs = nodePath.join(dir, newPartName(ctx.io.partStyle));
  ctx.journal.append({
    t: 'part',
    jobId: ctx.jobId,
    itemId: target.itemId,
    destinationId: target.destinationId,
    part: partAbs,
  });
  ctx.parts.add(partAbs);
  try {
    const handle = await ctx.io.open(partAbs, 'wx', { noCache: true });
    if (ctx.io.partStyle === 'hidden-attr') await ctx.io.hideFile(partAbs);
    handle.preallocate(sizeBytes);
    return { target, partAbs, handle, error: undefined, writeMs: 0 };
  } catch (e) {
    await removePart(ctx, partAbs);
    throw await classifyDestinationError(ctx.io, e, target.destinationId, target.destRoot);
  }
}

/**
 * Reads one block; on error: retries after each delay, then re-reads the block in smaller pieces; a block
 * that still fails is UNREADABLE. A vanished source root aborts at once with SOURCE_GONE.
 */
async function readResilient(
  ctx: CopyContext,
  src: IoHandle,
  source: CopySource,
  buf: Buffer,
  length: number,
  position: number,
): Promise<number> {
  const fail = (e: unknown): Promise<DitError> =>
    classifySourceError(ctx.io, e, source.root, source.absPath);
  let last: unknown;
  try {
    return await src.read(buf, length, position);
  } catch (e) {
    last = e;
    const c = await fail(e);
    if (c.code === 'SOURCE_GONE') throw c;
  }
  for (const delay of ctx.tuning.readRetryDelaysMs) {
    await ctx.clock.sleep(delay);
    throwIfAborted(ctx.signal);
    try {
      return await src.read(buf, length, position);
    } catch (e) {
      last = e;
      const c = await fail(e);
      if (c.code === 'SOURCE_GONE') throw c;
    }
  }
  for (const piece of ctx.tuning.fallbackBlockSizes) {
    let total = 0;
    try {
      for (let off = 0; off < length; off += piece) {
        throwIfAborted(ctx.signal);
        const want = Math.min(piece, length - off);
        const n = await src.read(buf.subarray(off), want, position + off);
        total += n;
        if (n < want) break;
      }
      return total;
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      last = e;
      const c = await fail(e);
      if (c.code === 'SOURCE_GONE') throw c;
    }
  }
  throw new DitError(
    'UNREADABLE',
    'source block could not be read',
    { path: source.absPath, offset: position, length },
    { cause: last },
  );
}

async function closeQuietly(h: IoHandle): Promise<void> {
  try {
    await h.close();
  } catch {
    // already failing; the temp file is cleaned up separately
  }
}

/**
 * Steps 1–6 of the per-file transaction: pre-check, temp file per destination, block pipeline (read once,
 * hash in a worker, write to every destination with bounded blocks in flight), read-error recovery,
 * source re-stat, fsync + size check. Every `.part` it leaves behind is listed in `written`.
 * Throws SOURCE_CHANGED (caller restarts), UNREADABLE, SOURCE_GONE, NO_SPACE, DESTINATION_GONE.
 */
export async function copyToParts(
  ctx: CopyContext,
  source: CopySource,
  targets: PartTarget[],
): Promise<CopyOutcome> {
  throwIfAborted(ctx.signal);
  let before: IoStat;
  try {
    before = await ctx.io.stat(source.absPath);
  } catch (e) {
    throw await classifySourceError(ctx.io, e, source.root, source.absPath);
  }
  if (!before.isFile)
    throw new DitError('READ_ERROR', 'source is not a regular file', { path: source.absPath });
  if (source.expected && !sameStat(before, source.expected)) {
    throw new DitError('SOURCE_CHANGED', 'source changed since the plan was made', {
      path: source.absPath,
      phase: 'plan',
      planned: source.expected,
      actual: { sizeBytes: before.size, mtimeMs: before.mtimeMs },
    });
  }
  const size = before.size;

  const parts: OpenPart[] = [];
  let src: IoHandle | undefined;
  const hash = ctx.hashes.stream();
  const inflight = new Set<Promise<void>>();
  const state: { jobLevel: DitError | undefined } = { jobLevel: undefined };
  const cleanupAll = async (): Promise<void> => {
    await Promise.allSettled([...inflight]);
    hash.dispose();
    if (src) await closeQuietly(src);
    for (const p of parts) {
      await closeQuietly(p.handle);
      await removePart(ctx, p.partAbs);
    }
  };

  try {
    for (const t of targets) parts.push(await createPart(ctx, t, size));
    try {
      src = await ctx.io.open(source.absPath, 'r');
    } catch (e) {
      throw await classifySourceError(ctx.io, e, source.root, source.absPath);
    }

    const writeTo = async (p: OpenPart, buf: Buffer, n: number, pos: number): Promise<void> => {
      if (p.error) return;
      const t0 = ctx.clock.monotonicMs();
      try {
        await p.handle.write(buf, n, pos);
        const ms = ctx.clock.monotonicMs() - t0;
        p.writeMs += ms;
        ctx.onBytes(p.target, n, ms);
      } catch (e) {
        p.error = await classifyDestinationError(
          ctx.io,
          e,
          p.target.destinationId,
          p.target.destRoot,
        );
        if (isJobLevel(p.error)) state.jobLevel ??= p.error;
      }
    };

    let pos = 0;
    while (pos < size) {
      throwIfAborted(ctx.signal);
      if (state.jobLevel) throw state.jobLevel;
      if (parts.every((p) => p.error)) break;
      const slot = await ctx.slots.acquire();
      let n: number;
      try {
        n = await readResilient(
          ctx,
          src,
          source,
          slot.buf,
          Math.min(ctx.tuning.blockSize, slot.size, size - pos),
          pos,
        );
      } catch (e) {
        ctx.slots.release(slot);
        throw e;
      }
      if (n === 0) {
        ctx.slots.release(slot);
        throw new DitError('SOURCE_CHANGED', 'source file shrank during copy', {
          path: source.absPath,
          phase: 'copy',
        });
      }
      const at = pos;
      const block = Promise.all([
        hash.update(slot, n),
        ...parts.map((p) => writeTo(p, slot.buf, n, at)),
      ])
        .then(() => undefined)
        .finally(() => {
          ctx.slots.release(slot);
          inflight.delete(block);
        });
      // Errors surface through Promise.all below; avoid an unhandled rejection in between.
      block.catch(() => undefined);
      inflight.add(block);
      pos += n;
    }
    await Promise.all(inflight);
    if (state.jobLevel) throw state.jobLevel;
    const xxh128 = await hash.digest();

    // Step 5: has the source changed while we copied it?
    let after: IoStat;
    try {
      after = await ctx.io.stat(source.absPath);
    } catch (e) {
      throw await classifySourceError(ctx.io, e, source.root, source.absPath);
    }
    if (!sameStat(after, { sizeBytes: before.size, mtimeMs: before.mtimeMs })) {
      throw new DitError('SOURCE_CHANGED', 'source changed during copy', {
        path: source.absPath,
        phase: 'copy',
      });
    }
    await src.close();

    // Step 6: fsync and check the written size.
    for (const p of parts) {
      if (p.error) continue;
      try {
        await p.handle.sync();
        const st = await p.handle.stat();
        if (st.size !== size) {
          throw new DitError('HASH_MISMATCH', 'written size differs from source size', {
            written: st.size,
            expected: size,
          });
        }
        await p.handle.close();
      } catch (e) {
        p.error = await classifyDestinationError(
          ctx.io,
          e,
          p.target.destinationId,
          p.target.destRoot,
        );
        if (isJobLevel(p.error)) throw p.error;
      }
    }

    const written: WrittenPart[] = [];
    const failed: CopyOutcome['failed'] = [];
    for (const p of parts) {
      if (p.error) {
        await closeQuietly(p.handle);
        await removePart(ctx, p.partAbs);
        failed.push({ target: p.target, error: p.error });
      } else {
        ctx.journal.append({
          t: 'copied',
          jobId: ctx.jobId,
          itemId: p.target.itemId,
          destinationId: p.target.destinationId,
          xxh128,
          sizeBytes: size,
        });
        written.push({
          target: p.target,
          partAbs: p.partAbs,
          writerBypassed: p.handle.cacheBypassed,
        });
      }
    }
    return { xxh128, sizeBytes: size, mtimeMs: before.mtimeMs, written, failed };
  } catch (e) {
    await cleanupAll();
    throw e;
  }
}
