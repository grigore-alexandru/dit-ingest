import type { FileProgress, ProgressSnapshot } from '@dit/shared';
import type { RateWindow } from './eta.js';

export interface StatusBarModel {
  filesDone: number;
  filesTotal: number;
  filesFailed: number;
  bytesDone: number;
  bytesTotal: number;
  /** 0..1 of bytes over all destinations. */
  fraction: number;
  /** Instantaneous rate from the server (null when not live). */
  bytesPerSec: number | null;
  /** Moving-average rate used for the ETA (null until enough samples). */
  avgBytesPerSec: number | null;
  etaSec: number | null;
}

/**
 * Status bar numbers. `live` = the engine connection is open and the job is running; otherwise
 * rates and ETA are null (never extrapolated from stale data).
 */
export function statusBarModel(
  snapshot: ProgressSnapshot,
  window: RateWindow,
  live: boolean,
): StatusBarModel {
  const { totals } = snapshot;
  const running = live && snapshot.state === 'running';
  const remaining = Math.max(0, totals.bytes - totals.bytesDone);
  const done = remaining === 0 && totals.bytes > 0;
  return {
    filesDone: totals.filesVerified,
    filesTotal: totals.files,
    filesFailed: totals.filesFailed,
    bytesDone: totals.bytesDone,
    bytesTotal: totals.bytes,
    fraction: totals.bytes > 0 ? Math.min(1, totals.bytesDone / totals.bytes) : 0,
    bytesPerSec: running ? snapshot.bytesPerSec : null,
    avgBytesPerSec: running ? window.rate() : null,
    etaSec: done ? 0 : running ? window.eta(remaining) : null,
  };
}

/** Applies a snapshot's file list to the client file table (full = replace, else upsert). */
export function mergeFiles(
  table: ReadonlyMap<string, FileProgress>,
  snapshot: ProgressSnapshot,
): Map<string, FileProgress> {
  const next = snapshot.full ? new Map<string, FileProgress>() : new Map(table);
  for (const f of snapshot.files) next.set(f.fileId, f);
  return next;
}

const STATUS_ORDER: Record<FileProgress['status'], number> = {
  Copying: 0,
  Verifying: 1,
  Mismatch: 2,
  Failed: 3,
  Unreadable: 4,
  Pending: 5,
  Verified: 6,
  Duplicate: 7,
  Excluded: 8,
};

/** Active first, then problems, then pending, then finished. Stable by name within a group. */
export function sortFiles(files: Iterable<FileProgress>): FileProgress[] {
  return [...files].sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.name.localeCompare(b.name),
  );
}

export function isProblem(status: FileProgress['status']): boolean {
  return status === 'Failed' || status === 'Mismatch' || status === 'Unreadable';
}
