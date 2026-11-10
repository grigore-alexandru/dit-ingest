import nodePath from 'node:path';
import type {
  DestinationProgress,
  DriveId,
  FileProgress,
  FileStatus,
  IsoUtc,
  JobId,
  JobState,
  ProgressSnapshot,
} from '@dit/shared';

export interface ModelItem {
  itemId: string;
  sourceVolumeKey: string;
  sizeBytes: number;
  /** Project-relative target path per destination drive. */
  targets: { driveId: string; targetPath: string }[];
}

export interface ModelDestination {
  driveId: string;
  name: string;
}

/** Least advanced first: the overall status of a file is the first one any destination still has. */
const ORDER: FileStatus[] = [
  'Failed',
  'Unreadable',
  'Mismatch',
  'Pending',
  'Copying',
  'Verifying',
  'Duplicate',
  'Excluded',
  'Verified',
];
const FAILED = new Set<FileStatus>(['Failed', 'Unreadable', 'Mismatch']);
const IN_FLIGHT = new Set<FileStatus>(['Copying', 'Verifying']);

/**
 * API progress model of one job. The engine (or a verify/sync runner) pushes per-(file, destination) statuses;
 * the model builds contract snapshots (`ProgressSnapshotSchema`): `full` lists every file, a delta lists the
 * in-flight files plus every file that changed since the previous snapshot.
 */
export class ProgressModel {
  state: JobState = 'pending';
  readonly #jobId: JobId;
  readonly #items: ModelItem[];
  readonly #dests: ModelDestination[];
  readonly #sources: { volumeKey: string; label: string }[];
  readonly #status = new Map<string, FileStatus>();
  readonly #finalPath = new Map<string, string>();
  readonly #errors = new Map<string, string>();
  readonly #changed = new Set<string>();
  #seq = 0;
  #lastBytes = 0;
  #lastAt = 0;
  #rate = 0;
  /** Totals for jobs that are not file-per-item (verify). */
  extraTotals: {
    files: number;
    filesVerified: number;
    filesFailed: number;
    bytes: number;
    bytesDone: number;
  } | null = null;

  constructor(
    jobId: JobId,
    items: ModelItem[],
    dests: ModelDestination[],
    sources: { volumeKey: string; label: string }[],
  ) {
    this.#jobId = jobId;
    this.#items = items;
    this.#dests = dests;
    this.#sources = sources;
    for (const it of items)
      for (const t of it.targets) this.#status.set(key(it.itemId, t.driveId), 'Pending');
  }

  /** Records a status; returns true when something changed. */
  set(
    itemId: string,
    driveId: string,
    status: FileStatus,
    finalTargetPath?: string,
    error?: string,
  ): boolean {
    const k = key(itemId, driveId);
    const prev = this.#status.get(k);
    if (prev === undefined) return false;
    let changed = prev !== status;
    this.#status.set(k, status);
    if (finalTargetPath !== undefined && this.#finalPath.get(k) !== finalTargetPath) {
      this.#finalPath.set(k, finalTargetPath);
      changed = true;
    }
    if (error !== undefined) this.#errors.set(itemId, error);
    if (changed) this.#changed.add(itemId);
    return changed;
  }

  statusOf(itemId: string, driveId: string): FileStatus | undefined {
    return this.#status.get(key(itemId, driveId));
  }

  #file(it: ModelItem): FileProgress {
    const dests = it.targets.map((t) => {
      const st = this.#status.get(key(it.itemId, t.driveId)) ?? 'Pending';
      return {
        driveId: t.driveId as DriveId,
        status: st,
        bytesDone: st === 'Verified' ? it.sizeBytes : 0,
        targetPath: this.#finalPath.get(key(it.itemId, t.driveId)) ?? t.targetPath,
      };
    });
    const overall = ORDER.find((s) => dests.some((d) => d.status === s)) ?? 'Pending';
    const first = dests[0]?.targetPath ?? it.itemId;
    return {
      fileId: it.itemId,
      name: nodePath.posix.basename(first),
      sourceVolumeKey: it.sourceVolumeKey,
      sizeBytes: it.sizeBytes,
      status: overall,
      destinations: dests,
      retries: 0,
      error: this.#errors.get(it.itemId) ?? null,
    };
  }

  snapshot(full: boolean, nowMs: number): ProgressSnapshot {
    const files = this.#items.map((it) => this.#file(it));
    let bytes = 0;
    let bytesDone = 0;
    for (const f of files) {
      for (const d of f.destinations) {
        bytes += f.sizeBytes;
        bytesDone += d.bytesDone;
      }
    }
    if (this.#lastAt === 0) {
      this.#lastAt = nowMs;
      this.#lastBytes = bytesDone;
    } else if (nowMs - this.#lastAt >= 500) {
      this.#rate = Math.max(0, ((bytesDone - this.#lastBytes) * 1000) / (nowMs - this.#lastAt));
      this.#lastAt = nowMs;
      this.#lastBytes = bytesDone;
    }
    const totals = this.extraTotals ?? {
      files: files.length,
      filesVerified: files.filter((f) => f.status === 'Verified').length,
      filesFailed: files.filter((f) => FAILED.has(f.status)).length,
      bytes,
      bytesDone,
    };
    const destinations: DestinationProgress[] = this.#dests.map((d) => {
      const mine = files.flatMap((f) => {
        const t = f.destinations.find((x) => x.driveId === d.driveId);
        return t === undefined ? [] : [{ f, t }];
      });
      const folders = new Map<string, DestinationProgress['folders'][number]>();
      for (const { f, t } of mine) {
        const dir = nodePath.posix.dirname(t.targetPath);
        const path = dir === '.' ? '' : dir;
        const fo = folders.get(path) ?? {
          path: path === '' ? '.' : path,
          done: 0,
          total: 0,
          bytesDone: 0,
          bytesTotal: 0,
        };
        fo.total += 1;
        fo.bytesTotal += f.sizeBytes;
        if (t.status === 'Verified') {
          fo.done += 1;
          fo.bytesDone += f.sizeBytes;
        }
        folders.set(path, fo);
      }
      const filesDone = mine.filter((x) => x.t.status === 'Verified').length;
      const done = mine.length > 0 && filesDone === mine.length;
      return {
        driveId: d.driveId as DriveId,
        name: d.name,
        state: done ? 'done' : this.state === 'running' ? 'active' : 'waiting',
        bytesPerSec: this.state === 'running' ? this.#rate / Math.max(1, this.#dests.length) : 0,
        bytesDone: mine.reduce((n, x) => n + x.t.bytesDone, 0),
        bytesTotal: mine.reduce((n, x) => n + x.f.sizeBytes, 0),
        filesDone,
        filesTotal: mine.length,
        folders: [...folders.values()].sort((a, b) => a.path.localeCompare(b.path)),
      };
    });
    const perSource = new Map<string, number>();
    for (const f of files)
      perSource.set(f.sourceVolumeKey, (perSource.get(f.sourceVolumeKey) ?? 0) + f.sizeBytes);
    const destCount = Math.max(1, this.#dests.length);
    const out: ProgressSnapshot = {
      jobId: this.#jobId,
      seq: this.#seq++,
      at: new Date(nowMs).toISOString() as IsoUtc,
      state: this.state,
      totals,
      bytesPerSec: this.state === 'running' ? this.#rate : 0,
      sources: this.#sources.map((s) => {
        const total = perSource.get(s.volumeKey) ?? 0;
        return {
          volumeKey: s.volumeKey,
          label: s.label,
          bytesPerSec: this.state === 'running' ? this.#rate / destCount : 0,
          bytesRead: Math.min(total, Math.round(bytesDone / destCount)),
          bytesTotal: total,
        };
      }),
      destinations,
      full,
      files: full
        ? files
        : files.filter((f) => this.#changed.has(f.fileId) || IN_FLIGHT.has(f.status)),
    };
    this.#changed.clear();
    return out;
  }
}

const key = (itemId: string, driveId: string): string => `${itemId}\u0000${driveId}`;
