import type { FileStatus, JobState } from '@dit/shared';
import { DitError } from '../errors/index.js';
import { recordKey } from './journal.js';
import { relDir, resolveUnder } from './names.js';
import type {
  CopyDestination,
  CopyItem,
  CopyPlanInput,
  CopyTarget,
  DestinationProgress,
  DestinationState,
  FileProgress,
  ProgressSnapshot,
  VerifiedRecord,
} from './types.js';

export interface DestRuntime {
  dest: CopyDestination;
  state: DestinationState;
  consecutiveFailures: number;
  writeBytes: number;
  writeMs: number;
  /** Disappeared while files were waiting for their durable batch: re-verify them before committing. */
  lost: boolean;
}

/** Work and outcome of one (item, destination) pair. */
export interface TargetState {
  key: string;
  item: CopyItem;
  target: CopyTarget;
  projectRelRoot: string;
  dest: DestRuntime;
  status: FileStatus;
  /** Failed attempts (mismatch, write error) so far. */
  attempts: number;
  copiedBytes: number;
  /** Set once renamed to its final name (verified, waiting for or done with its durable batch). */
  finalAbs: string | undefined;
  record: VerifiedRecord | undefined;
  committed: boolean;
  /** Verified by an earlier job (CommitSink.isVerified). */
  skipped: boolean;
  failureCode: string | undefined;
}

export const TERMINAL_JOB_STATES: readonly JobState[] = ['completed', 'failed', 'cancelled'];

export function isSettled(t: TargetState): boolean {
  return (
    t.committed ||
    t.finalAbs !== undefined ||
    t.status === 'Failed' ||
    t.status === 'Unreadable' ||
    t.dest.state === 'behind'
  );
}

/** Root of the source (card or folder) derived from the absolute and relative path, or null. */
export function sourceRootOf(item: CopyItem, sep: string): string | null {
  const rel = item.sourceRelPath.split('/').join(sep);
  if (!item.sourceAbsPath.endsWith(sep + rel)) return null;
  return item.sourceAbsPath.slice(0, item.sourceAbsPath.length - rel.length - 1) || sep;
}

/** Validates the plan shape and builds the per-target table. */
export function buildTargets(plan: CopyPlanInput, dests: Map<string, DestRuntime>): TargetState[] {
  const seen = new Set<string>();
  const out: TargetState[] = [];
  for (const item of plan.items) {
    if (seen.has(item.itemId))
      throw new DitError('INVALID_INPUT', 'duplicate itemId in plan', { itemId: item.itemId });
    seen.add(item.itemId);
    if (!Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 0) {
      throw new DitError('INVALID_INPUT', 'invalid sizeBytes', { itemId: item.itemId });
    }
    const destIds = new Set<string>();
    for (const target of item.targets) {
      const d = dests.get(target.destinationId);
      if (!d)
        throw new DitError('INVALID_INPUT', 'target references an unknown destination', {
          itemId: item.itemId,
          destinationId: target.destinationId,
        });
      if (d.dest.root !== target.destRoot) {
        throw new DitError('INVALID_INPUT', 'target destRoot differs from its destination root', {
          itemId: item.itemId,
        });
      }
      if (destIds.has(target.destinationId))
        throw new DitError('INVALID_INPUT', 'two targets on one destination', {
          itemId: item.itemId,
        });
      destIds.add(target.destinationId);
      resolveUnder(target.destRoot, target.relPath);
      const projectRelRoot = target.projectRelRoot ?? target.relPath.split('/')[0] ?? '';
      if (!target.relPath.startsWith(`${projectRelRoot}/`)) {
        throw new DitError('INVALID_INPUT', 'relPath is not inside its project folder', {
          itemId: item.itemId,
          relPath: target.relPath,
          projectRelRoot,
        });
      }
      out.push(newTarget(item, target, projectRelRoot, d));
    }
  }
  return out;
}

function newTarget(
  item: CopyItem,
  target: CopyTarget,
  projectRelRoot: string,
  dest: DestRuntime,
): TargetState {
  return {
    key: recordKey(item.itemId, target.destinationId),
    item,
    target,
    projectRelRoot,
    dest,
    status: 'Pending',
    attempts: 0,
    copiedBytes: 0,
    finalAbs: undefined,
    record: undefined,
    committed: false,
    skipped: false,
    failureCode: undefined,
  };
}

export function bytesProgress(targets: Iterable<TargetState>): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const t of targets) {
    if (t.dest.state === 'behind' && !t.committed) continue;
    total += t.item.sizeBytes;
    if (
      t.committed ||
      t.finalAbs !== undefined ||
      t.status === 'Failed' ||
      t.status === 'Unreadable'
    )
      done += t.item.sizeBytes;
    else done += Math.min(t.copiedBytes, t.item.sizeBytes);
  }
  return { done, total };
}

export function buildSnapshot(args: {
  jobId: string;
  state: JobState;
  items: readonly CopyItem[];
  byItem: Map<string, TargetState[]>;
  dests: Map<string, DestRuntime>;
  files: FileProgress[];
  mbPerSec: number;
  etaSeconds: number | null;
}): ProgressSnapshot {
  let filesDone = 0;
  for (const item of args.items) {
    if ((args.byItem.get(item.itemId) ?? []).every(isSettled)) filesDone++;
  }
  const destinations: DestinationProgress[] = [];
  for (const d of args.dests.values()) {
    const folders = new Map<string, { done: number; total: number }>();
    let done = 0;
    let total = 0;
    for (const ts of args.byItem.values()) {
      for (const t of ts) {
        if (t.dest !== d) continue;
        const dir = relDir(t.target.relPath);
        const f = folders.get(dir) ?? { done: 0, total: 0 };
        f.total++;
        total++;
        if (t.committed) {
          f.done++;
          done++;
        }
        folders.set(dir, f);
      }
    }
    destinations.push({
      destinationId: d.dest.destinationId,
      state: d.state,
      filesDone: done,
      filesTotal: total,
      folders: [...folders].map(([dir, f]) => ({ relDir: dir, ...f })),
    });
  }
  const bytes = bytesProgress([...args.byItem.values()].flat());
  return {
    jobId: args.jobId,
    state: args.state,
    filesDone,
    filesTotal: args.items.length,
    bytesDone: bytes.done,
    bytesTotal: bytes.total,
    mbPerSec: args.mbPerSec,
    etaSeconds: args.etaSeconds,
    files: args.files,
    destinations,
  };
}
