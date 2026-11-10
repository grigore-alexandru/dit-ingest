import type {
  DriveId,
  FileProgress,
  FileStatus,
  FolderProgress,
  IsoUtc,
  Job,
  JobId,
  JobState,
  ApiPlan,
  ProgressSnapshot,
} from '@dit/shared';
import type { MockDestinationDef, MockSourceDef } from './devices.js';

interface DestTask {
  driveId: DriveId;
  status: FileStatus;
  copied: number;
  verified: number;
  targetPath: string;
}

interface SimFile {
  fileId: string;
  name: string;
  volumeKey: string;
  size: number;
  dests: DestTask[];
  retries: number;
}

const ORDER: FileStatus[] = ['Pending', 'Copying', 'Verifying', 'Verified'];

function overall(f: SimFile): FileStatus {
  let min = ORDER.length - 1;
  for (const d of f.dests) min = Math.min(min, ORDER.indexOf(d.status));
  return ORDER[min] ?? 'Pending';
}

function dirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

/**
 * Simulated ingest job: one file is read at a time and written to every destination in lock-step
 * (bounded by the slowest of source / destinations); each destination then re-reads the file to
 * verify it, in a FIFO queue that overlaps with the next copy.
 */
export class JobSim {
  state: JobState = 'running';
  readonly createdAt: IsoUtc;
  startedAt: IsoUtc;
  endedAt: IsoUtc | null = null;
  private readonly files: SimFile[];
  private seq = 0;
  private t = 0;
  private changed = new Set<string>();
  private destRate = new Map<string, number>();
  private srcRate = new Map<string, number>();
  private verifyQueues = new Map<DriveId, SimFile[]>();
  private cursor = 0;

  constructor(
    readonly jobId: JobId,
    readonly title: string,
    readonly plan: ApiPlan,
    private readonly sources: MockSourceDef[],
    private readonly destinations: MockDestinationDef[],
    private readonly now: () => number,
  ) {
    this.createdAt = new Date(now()).toISOString() as IsoUtc;
    this.startedAt = this.createdAt;
    this.files = plan.items
      .filter((i) => i.targetPath !== null)
      .map((i) => ({
        fileId: i.itemId,
        name: (i.targetPath ?? i.originalName).split('/').pop() ?? i.originalName,
        volumeKey: i.sourceVolumeKey,
        size: i.sizeBytes,
        retries: 0,
        dests: i.diff
          .filter((d) => d.outcome !== 'existing')
          .map((d): DestTask => ({
            driveId: d.driveId,
            status: 'Pending',
            copied: 0,
            verified: 0,
            targetPath:
              d.outcome === 'conflict'
                ? (i.targetPath ?? '').replace(/(\.[^.]+)$/, '_1$1')
                : (i.targetPath ?? ''),
          })),
      }))
      .filter((f) => f.dests.length > 0)
      .sort((a, b) => a.volumeKey.localeCompare(b.volumeKey));
    for (const d of destinations)
      if (d.destination.driveId) this.verifyQueues.set(d.destination.driveId, []);
  }

  get isActive(): boolean {
    return this.state === 'running' || this.state === 'paused';
  }

  private destDef(id: DriveId): MockDestinationDef | undefined {
    return this.destinations.find((d) => d.destination.driveId === id);
  }

  /** Advances the simulation by dt seconds. */
  advance(dt: number): void {
    this.t += dt;
    const written = new Map<string, number>();
    const read = new Map<string, number>();
    if (this.state === 'running') {
      this.copy(dt, written, read);
      this.verify(dt);
      if (this.files.every((f) => overall(f) === 'Verified')) {
        this.state = 'completed';
        this.endedAt = new Date(this.now()).toISOString() as IsoUtc;
      }
    }
    // ~1 s exponential smoothing of the instantaneous rates.
    const alpha = Math.min(1, dt / 1);
    for (const d of this.destinations) {
      const id = d.destination.driveId ?? '';
      const inst = dt > 0 ? (written.get(id) ?? 0) / dt : 0;
      this.destRate.set(id, (this.destRate.get(id) ?? 0) * (1 - alpha) + inst * alpha);
    }
    for (const s of this.sources) {
      const key = s.source.volume.volumeKey;
      const inst = dt > 0 ? (read.get(key) ?? 0) / dt : 0;
      this.srcRate.set(key, (this.srcRate.get(key) ?? 0) * (1 - alpha) + inst * alpha);
    }
  }

  private copy(dt: number, written: Map<string, number>, read: Map<string, number>): void {
    let budgetSec = dt;
    while (budgetSec > 1e-6 && this.cursor < this.files.length) {
      const f = this.files[this.cursor];
      if (!f) break;
      const src = this.sources.find((s) => s.source.volume.volumeKey === f.volumeKey);
      const jitter = 0.9 + 0.08 * Math.sin(this.t * 1.7) + 0.04 * Math.sin(this.t * 5.3);
      const destSpeed = Math.min(...f.dests.map((d) => this.destDef(d.driveId)?.writeSpeed ?? 1e8));
      const rate = Math.min(src?.readSpeed ?? 1e8, destSpeed) * jitter;
      const remaining = f.size - (f.dests[0]?.copied ?? 0);
      const bytes = Math.min(remaining, rate * budgetSec);
      budgetSec -= bytes / rate;
      read.set(f.volumeKey, (read.get(f.volumeKey) ?? 0) + bytes);
      for (const d of f.dests) {
        d.copied = Math.min(f.size, d.copied + bytes);
        d.status = 'Copying';
        written.set(d.driveId, (written.get(d.driveId) ?? 0) + bytes);
      }
      this.changed.add(f.fileId);
      if ((f.dests[0]?.copied ?? 0) >= f.size) {
        for (const d of f.dests) {
          d.status = 'Verifying';
          this.verifyQueues.get(d.driveId)?.push(f);
        }
        // One simulated transient read error (retried successfully) for the per-file list.
        if (this.cursor === 23) f.retries = 1;
        this.cursor += 1;
      }
    }
  }

  private verify(dt: number): void {
    for (const [driveId, queue] of this.verifyQueues) {
      let budget = (this.destDef(driveId)?.verifySpeed ?? 1e8) * dt;
      while (budget > 0 && queue.length > 0) {
        const f = queue[0];
        const d = f?.dests.find((x) => x.driveId === driveId);
        if (!f || !d) {
          queue.shift();
          continue;
        }
        const step = Math.min(budget, f.size - d.verified);
        d.verified += step;
        budget -= step;
        if (d.verified >= f.size) {
          d.status = 'Verified';
          queue.shift();
          this.changed.add(f.fileId);
        }
      }
    }
  }

  pause(): void {
    if (this.state === 'running') this.state = 'paused';
  }
  resume(): void {
    if (this.state === 'paused' || this.state === 'interrupted') this.state = 'running';
  }
  cancel(): void {
    if (this.isActive) {
      this.state = 'cancelled';
      this.endedAt = new Date(this.now()).toISOString() as IsoUtc;
    }
  }

  /** Files with exactly one Verified destination (for the single-copy banner). */
  singleCopyFiles(): number {
    return this.files.filter((f) => f.dests.filter((d) => d.status === 'Verified').length === 1)
      .length;
  }

  private fileProgress(f: SimFile): FileProgress {
    return {
      fileId: f.fileId,
      name: f.name,
      sourceVolumeKey: f.volumeKey,
      sizeBytes: f.size,
      status: overall(f),
      destinations: f.dests.map((d) => ({
        driveId: d.driveId,
        status: d.status,
        bytesDone: Math.round(d.copied),
        targetPath: d.targetPath,
      })),
      retries: f.retries,
      error: null,
    };
  }

  /** `consume` = this snapshot goes to the event stream (clears the delta set, bumps seq). */
  snapshot(full: boolean, consume = true): ProgressSnapshot {
    let bytes = 0;
    let bytesDone = 0;
    let filesVerified = 0;
    for (const f of this.files) {
      if (overall(f) === 'Verified') filesVerified += 1;
      for (const d of f.dests) {
        bytes += f.size;
        bytesDone += d.copied;
      }
    }
    const live = this.state === 'running';
    const destinations = this.destinations.flatMap((d) => {
      const id = d.destination.driveId;
      if (id === null || !this.files.some((f) => f.dests.some((x) => x.driveId === id))) return [];
      const folders = new Map<string, FolderProgress>();
      let dBytes = 0,
        dDone = 0,
        fDone = 0,
        fTotal = 0;
      for (const f of this.files) {
        const t = f.dests.find((x) => x.driveId === id);
        if (!t) continue;
        const path = dirname(t.targetPath);
        const fp = folders.get(path) ?? { path, done: 0, total: 0, bytesDone: 0, bytesTotal: 0 };
        fp.total += 1;
        fp.bytesTotal += f.size;
        fp.bytesDone += Math.round(t.copied);
        if (t.status === 'Verified') {
          fp.done += 1;
          fDone += 1;
        }
        folders.set(path, fp);
        dBytes += f.size;
        dDone += t.copied;
        fTotal += 1;
      }
      const rate = live ? (this.destRate.get(id) ?? 0) : 0;
      const state: ProgressSnapshot['destinations'][number]['state'] =
        fDone === fTotal ? 'done' : rate > 0 ? 'active' : 'waiting';
      return [
        {
          driveId: id,
          name: d.destination.name,
          state,
          bytesPerSec: rate,
          bytesDone: Math.round(dDone),
          bytesTotal: dBytes,
          filesDone: fDone,
          filesTotal: fTotal,
          folders: [...folders.values()],
        },
      ];
    });
    const sources = this.sources
      .filter((s) => this.files.some((f) => f.volumeKey === s.source.volume.volumeKey))
      .map((s) => {
        const key = s.source.volume.volumeKey;
        const mine = this.files.filter((f) => f.volumeKey === key);
        return {
          volumeKey: key,
          label: s.source.card?.shortLabel ?? s.source.volume.label ?? key,
          bytesPerSec: live ? (this.srcRate.get(key) ?? 0) : 0,
          bytesRead: Math.round(mine.reduce((sum, f) => sum + (f.dests[0]?.copied ?? 0), 0)),
          bytesTotal: mine.reduce((sum, f) => sum + f.size, 0),
        };
      });
    const files = full
      ? this.files.map((f) => this.fileProgress(f))
      : this.files
          .filter(
            (f) =>
              this.changed.has(f.fileId) || overall(f) === 'Copying' || overall(f) === 'Verifying',
          )
          .map((f) => this.fileProgress(f));
    if (consume) {
      this.changed.clear();
      this.seq += 1;
    }
    return {
      jobId: this.jobId,
      seq: this.seq,
      at: new Date(this.now()).toISOString() as IsoUtc,
      state: this.state,
      totals: {
        files: this.files.length,
        filesVerified,
        filesFailed: 0,
        bytes,
        bytesDone: Math.round(bytesDone),
      },
      bytesPerSec: live ? destinations.reduce((s, d) => s + d.bytesPerSec, 0) : 0,
      sources,
      destinations,
      full,
      files,
    };
  }

  toJob(): Job {
    return {
      jobId: this.jobId,
      kind: 'ingest',
      state: this.state,
      title: this.title,
      planId: this.plan.planId,
      projectId: this.plan.project.projectId,
      sessionId: null,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      error: null,
      progress: this.snapshot(true, false),
    };
  }
}
