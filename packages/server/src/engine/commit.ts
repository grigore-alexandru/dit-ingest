import nodePath from 'node:path';
import { isDitError } from '../errors/index.js';
import { removePart } from './copy-file.js';
import { AbortedError, classifyDestinationError } from './errors.js';
import type { HashPool, SlotPool } from './hash-pool.js';
import type { IoProvider } from './io.js';
import type { Journal, RenameInfo } from './journal.js';
import { resolveUnder, suffixedRelPath } from './names.js';
import type { CommitSink, VerifiedRecord } from './types.js';
import { hashFileUncached } from './verify.js';

export interface FinalizeContext {
  io: IoProvider;
  hashes: HashPool;
  verifySlots: SlotPool;
  journal: Journal;
  jobId: string;
  parts: Set<string>;
  signal: AbortSignal;
}

export interface FinalizeInput {
  partAbs: string;
  destRoot: string;
  projectRelRoot: string;
  mtimeMs: number;
  /** relPath is the planned final name; collisionSuffixed/alreadyPresent are decided here. */
  record: VerifiedRecord;
}

export interface Finalized {
  finalAbs: string;
  info: RenameInfo;
}

const MAX_SUFFIX = 9999;

/**
 * Step 9: restore the original mtime, then rename `.part` → final name, never replacing anything (G2).
 * A taken name holding an identical file (same size and xxh128 on an uncached re-read) is recognized as
 * already present and our temp file is removed; otherwise the next free `_N` suffix is used and flagged.
 */
export async function finalizePart(ctx: FinalizeContext, input: FinalizeInput): Promise<Finalized> {
  const { io, journal, jobId } = ctx;
  try {
    await io.utimes(input.partAbs, input.mtimeMs, input.mtimeMs);
  } catch (e) {
    throw await classifyDestinationError(io, e, input.record.destinationId, input.destRoot);
  }
  for (let n = 0; n <= MAX_SUFFIX; n++) {
    const relPath = n === 0 ? input.record.relPath : suffixedRelPath(input.record.relPath, n);
    const finalAbs = resolveUnder(input.destRoot, relPath);
    const info: RenameInfo = {
      jobId,
      part: input.partAbs,
      final: finalAbs,
      destRoot: input.destRoot,
      projectRelRoot: input.projectRelRoot,
      mtimeMs: input.mtimeMs,
      record: { ...input.record, relPath, collisionSuffixed: n > 0 },
    };
    journal.append({ t: 'rename', ...info });
    try {
      await io.renameNoReplace(input.partAbs, finalAbs);
      ctx.parts.delete(input.partAbs);
      journal.append({ t: 'renamed', ...info });
      return { finalAbs, info };
    } catch (e) {
      if (!isDitError(e, 'NAME_COLLISION')) {
        throw await classifyDestinationError(io, e, input.record.destinationId, input.destRoot);
      }
    }
    if (await isIdentical(ctx, finalAbs, input.record)) {
      const present: RenameInfo = { ...info, record: { ...info.record, alreadyPresent: true } };
      journal.append({ t: 'renamed', ...present });
      await removePart(ctx, input.partAbs);
      return { finalAbs, info: present };
    }
  }
  throw await classifyDestinationError(
    io,
    new Error(`no free name for ${input.record.relPath} after ${String(MAX_SUFFIX)} suffixes`),
    input.record.destinationId,
    input.destRoot,
  );
}

async function isIdentical(
  ctx: FinalizeContext,
  path: string,
  rec: VerifiedRecord,
): Promise<boolean> {
  try {
    const st = await ctx.io.stat(path);
    if (!st.isFile || st.size !== rec.sizeBytes) return false;
    const r = await hashFileUncached(ctx.io, ctx.hashes, ctx.verifySlots, path, ctx.signal);
    return r.xxh128 === rec.xxh128 && r.sizeBytes === rec.sizeBytes;
  } catch (e) {
    if (e instanceof AbortedError) throw e;
    return false;
  }
}

export interface BatchEntry {
  finalAbs: string;
  info: RenameInfo;
}

export interface BatcherOptions {
  io: IoProvider;
  sink: CommitSink;
  journal: Journal;
  jobId: string;
  batchFiles: number;
  batchMs: number;
  onCommitted(entries: BatchEntry[]): void;
  /** A timer-triggered flush failed (the entries stay pending). */
  onError(e: unknown): void;
}

/**
 * Steps 10–11: every `batchFiles` files or `batchMs`, flush the touched directories (darwin: F_FULLFSYNC),
 * then one registry transaction, then a journal record. Nothing is committed before its rename is durable (G5).
 */
export class CommitBatcher {
  private pending: BatchEntry[] = [];
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> = Promise.resolve();
  private readonly opts: BatcherOptions;

  constructor(opts: BatcherOptions) {
    this.opts = opts;
  }

  get size(): number {
    return this.pending.length;
  }

  entries(): readonly BatchEntry[] {
    return this.pending;
  }

  /** Removes and returns the pending entries matching `pred` (they are re-checked by the caller). */
  take(pred: (e: BatchEntry) => boolean): BatchEntry[] {
    const taken = this.pending.filter(pred);
    this.pending = this.pending.filter((e) => !pred(e));
    return taken;
  }

  async add(entry: BatchEntry): Promise<void> {
    this.pending.push(entry);
    if (this.pending.length >= this.opts.batchFiles) {
      await this.flush();
      return;
    }
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.flush().catch((e: unknown) => {
        this.opts.onError(e);
      });
    }, this.opts.batchMs);
    this.timer.unref();
  }

  /** Serialized; resolves once everything pending at call time is committed. */
  flush(): Promise<void> {
    const run = this.flushing.then(() => this.flushNow());
    this.flushing = run.catch(() => undefined);
    return run;
  }

  stopTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async flushNow(): Promise<void> {
    this.stopTimer();
    if (this.pending.length === 0) return;
    const batch = this.pending;
    this.pending = [];
    try {
      const dirs = new Set(batch.map((b) => nodePath.dirname(b.finalAbs)));
      for (const dir of dirs) {
        const owner = batch.find((b) => nodePath.dirname(b.finalAbs) === dir);
        try {
          await this.opts.io.fsyncDir(dir);
        } catch (e) {
          throw owner
            ? await classifyDestinationError(
                this.opts.io,
                e,
                owner.info.record.destinationId,
                owner.info.destRoot,
              )
            : e;
        }
      }
      await this.opts.sink.commitBatch(batch.map((b) => b.info.record));
    } catch (e) {
      this.pending = [...batch, ...this.pending];
      throw e;
    }
    this.opts.journal.append({
      t: 'committed',
      jobId: this.opts.jobId,
      keys: batch.map((b) => [b.info.record.itemId, b.info.record.destinationId]),
    });
    this.opts.journal.sync();
    this.opts.onCommitted(batch);
  }
}
