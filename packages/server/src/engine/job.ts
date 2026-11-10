import { randomUUID } from 'node:crypto';
import os from 'node:os';
import nodePath from 'node:path';
import type { FileStatus, JobState } from '@dit/shared';
import { systemClock, type Clock } from '../clock/index.js';
import { DEFAULT_CONFIG, type AppConfig } from '../config/index.js';
import { DitError, isDitError } from '../errors/index.js';
import type { Logger } from '../log/index.js';
import type { MhlCreator } from '../mhl/index.js';
import { CommitBatcher, finalizePart, type BatchEntry } from './commit.js';
import {
  copyToParts,
  removePart,
  type CopyContext,
  type CopySource,
  type PartTarget,
  type WrittenPart,
} from './copy-file.js';
import { AbortedError, isJobLevel, messageOf } from './errors.js';
import { HashPool, type SlotPool } from './hash-pool.js';
import { guardIo, type IoProvider } from './io.js';
import {
  TERMINAL_JOB_STATES,
  buildSnapshot,
  buildTargets,
  bytesProgress,
  isSettled,
  sourceRootOf,
  type DestRuntime,
  type TargetState,
} from './job-state.js';
import { Journal } from './journal.js';
import { newPartName } from './names.js';
import { ProgressThrottle } from './progress.js';
import { TaskQueue } from './queue.js';
import { writeSessionMhl, type SessionMhlResult } from './session-mhl.js';
import type {
  CommitSink,
  CopyPlanInput,
  EngineEvent,
  EngineEventListener,
  PauseReason,
  TransferMode,
  VerifiedRecord,
  WriteGuard,
} from './types.js';
import { hashFileUncached } from './verify.js';

export interface EngineDeps {
  io: IoProvider;
  guard: WriteGuard;
  sink: CommitSink;
  /** App-local folder for the per-session JSONL journals (never on a source or destination). */
  journalDir: string;
  copy?: Partial<AppConfig['copy']>;
  progressHz?: number;
  clock?: Clock;
  logger?: Logger;
  /** Shared worker pool; created (and closed) by the job when absent. */
  hashes?: HashPool;
  /** Sleep prevention hook (macOS caffeinate / Windows SetThreadExecutionState). */
  preventSleep?: (on: boolean) => void;
  mhlCreator?: MhlCreator;
  /** auto mode: how long to measure destination speeds before choosing parallel or cascade. */
  autoMeasureMs?: number;
  /** auto mode: cascade when the slowest destination writes below this fraction of the fastest. */
  cascadeRatio?: number;
  /** Restarts allowed when the source changes during the copy. */
  maxSourceChangeRestarts?: number;
  /** Copy waits while this many files of one disk are waiting for verification. */
  verifyBacklogFiles?: number;
}

export interface JobSummary {
  jobId: string;
  state: JobState;
  mode: TransferMode;
  verified: number;
  skipped: number;
  alreadyPresent: number;
  collisions: number;
  failed: number;
  unreadable: number;
  behind: string[];
  mhl: SessionMhlResult[];
}

type StopReason = PauseReason | 'source-gone' | 'cancel';

interface WorkUnit {
  item: TargetState['item'];
  targets: TargetState[];
  via: 'card' | 'background';
}

const KIND_RANK: Record<string, number> = { ssd: 3, unknown: 2, hdd: 1, network: 0 };

/**
 * One copy job over a frozen plan: card lane (large files sequential, small files in parallel), pipelined
 * verification per physical disk, durable batched commits, optional cascade, pause/resume/cancel.
 */
export class CopyJob {
  readonly jobId: string;
  private state: JobState = 'pending';
  private readonly plan: CopyPlanInput;
  private readonly deps: EngineDeps;
  private readonly io: IoProvider;
  private readonly clock: Clock;
  private readonly cfg: AppConfig['copy'];
  private readonly dests = new Map<string, DestRuntime>();
  private readonly targets: TargetState[];
  private readonly byItem = new Map<string, TargetState[]>();
  private readonly verifyQueues = new Map<string, TaskQueue>();
  private readonly listeners = new Set<EngineEventListener>();
  private readonly parts = new Set<string>();
  private readonly itemHash = new Map<string, string>();
  private readonly progress: ProgressThrottle;
  private journal: Journal | undefined;
  private hashes: HashPool | undefined;
  private batcher: CommitBatcher | undefined;
  private abort = new AbortController();
  private stopReason: StopReason | undefined;
  private stopMessage: string | undefined;
  private running: Promise<JobSummary> | undefined;
  private mode: TransferMode = 'parallel';
  private modeDecided = false;
  private readonly secondary = new Set<string>();
  private runStartMs = 0;
  private cardQueue: WorkUnit[] = [];
  private bgQueue: WorkUnit[] = [];
  private readonly bgQueued = new Set<string>();
  private cardOutstanding = 0;
  private bgOutstanding = 0;
  private cardLaneDone = false;
  private cardReleased = false;
  private waiters: (() => void)[] = [];
  private mhlResults: SessionMhlResult[] = [];
  private started = false;

  constructor(plan: CopyPlanInput, deps: EngineDeps, opts: { jobId?: string } = {}) {
    this.jobId = opts.jobId ?? randomUUID();
    this.plan = plan;
    this.deps = deps;
    this.io = guardIo(deps.io, deps.guard);
    this.clock = deps.clock ?? systemClock;
    this.cfg = { ...DEFAULT_CONFIG.copy, ...deps.copy };
    for (const d of plan.destinations) {
      this.dests.set(d.destinationId, {
        dest: d,
        state: 'active',
        consecutiveFailures: 0,
        writeBytes: 0,
        writeMs: 0,
        lost: false,
      });
    }
    this.targets = buildTargets(plan, this.dests);
    for (const t of this.targets) {
      const list = this.byItem.get(t.item.itemId) ?? [];
      list.push(t);
      this.byItem.set(t.item.itemId, list);
    }
    this.progress = new ProgressThrottle({
      hz: deps.progressHz ?? 10,
      clock: this.clock,
      bytes: () => bytesProgress(this.targets),
      build: (files, mbPerSec, etaSeconds) =>
        buildSnapshot({
          jobId: this.jobId,
          state: this.state,
          items: plan.items,
          byItem: this.byItem,
          dests: this.dests,
          files,
          mbPerSec,
          etaSeconds,
        }),
      emit: (snapshot) => {
        this.emit({ type: 'progress', snapshot });
      },
    });
  }

  get currentState(): JobState {
    return this.state;
  }

  on(listener: EngineEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Current status of every (item, destination). */
  statuses(): {
    itemId: string;
    destinationId: string;
    status: FileStatus;
    finalRelPath?: string;
  }[] {
    return this.targets.map((t) => ({
      itemId: t.item.itemId,
      destinationId: t.target.destinationId,
      status: t.status,
      ...(t.record ? { finalRelPath: t.record.relPath } : {}),
    }));
  }

  start(): Promise<JobSummary> {
    if (this.started)
      throw new DitError('INVALID_INPUT', 'job already started', { jobId: this.jobId });
    this.started = true;
    return this.runOnce(true);
  }

  /** Continues a paused or interrupted job; the files that were in flight restart from zero. */
  async resume(): Promise<JobSummary> {
    if (this.state !== 'paused' && this.state !== 'interrupted') {
      throw new DitError('INVALID_INPUT', `cannot resume a ${this.state} job`, {
        jobId: this.jobId,
      });
    }
    for (const root of this.sourceRoots()) await this.mustExist(root, 'SOURCE_GONE');
    for (const d of this.dests.values())
      if (d.state !== 'behind') await this.mustExist(d.dest.root, 'DESTINATION_GONE');
    return this.runOnce(false);
  }

  /** Stops after the in-flight work is abandoned (temp files are removed on resume). */
  async pause(): Promise<void> {
    if (!this.running) return;
    this.stop('user');
    await this.running;
  }

  async cancel(): Promise<void> {
    if (this.running) {
      this.stop('cancel');
      await this.running;
      return;
    }
    if (TERMINAL_JOB_STATES.includes(this.state)) return;
    this.stopReason = 'cancel';
    if (!this.journal) {
      this.setState('cancelled');
      return;
    }
    await this.cleanupParts();
    if (![...this.dests.values()].some((d) => d.lost)) {
      try {
        await this.batcherOrThrow().flush();
      } catch {
        // stays uncommitted in the journal; startup recovery re-verifies it
      }
    }
    await this.finish();
  }

  /** "Continue on one destination": the other becomes a replica that is behind (synced later). */
  continueWithout(destinationId: string): void {
    const d = this.dests.get(destinationId);
    if (!d) throw new DitError('NOT_FOUND', 'unknown destination', { destinationId });
    if ([...this.dests.values()].every((x) => x === d || x.state === 'behind')) {
      throw new DitError('INVALID_INPUT', 'at least one destination must remain', {
        destinationId,
      });
    }
    d.state = 'behind';
    const pending = this.targets
      .filter((t) => t.dest === d && !t.committed && t.finalAbs === undefined)
      .map((t) => t.item.itemId);
    this.emit({
      type: 'destination-behind',
      jobId: this.jobId,
      destinationId,
      pendingItemIds: pending,
    });
    this.progress.touch();
  }

  summary(): JobSummary {
    const count = (s: FileStatus): number =>
      this.targets.filter((t) => t.status === s && t.dest.state !== 'behind').length;
    return {
      jobId: this.jobId,
      state: this.state,
      mode: this.mode,
      verified: this.targets.filter((t) => t.committed && !t.skipped).length,
      skipped: this.targets.filter((t) => t.skipped).length,
      alreadyPresent: this.targets.filter((t) => t.record?.alreadyPresent === true).length,
      collisions: this.targets.filter((t) => t.record?.collisionSuffixed === true).length,
      failed: count('Failed'),
      unreadable: count('Unreadable'),
      behind: [...this.dests.values()]
        .filter((d) => d.state === 'behind')
        .map((d) => d.dest.destinationId),
      mhl: this.mhlResults,
    };
  }

  // ---------------------------------------------------------------- run loop

  private async runOnce(first: boolean): Promise<JobSummary> {
    if (this.running)
      throw new DitError('INVALID_INPUT', 'job is already running', { jobId: this.jobId });
    const run = this.runInner(first);
    this.running = run;
    try {
      return await run;
    } finally {
      this.running = undefined;
    }
  }

  private async runInner(first: boolean): Promise<JobSummary> {
    this.stopReason = undefined;
    this.stopMessage = undefined;
    this.abort = new AbortController();
    this.runStartMs = this.clock.monotonicMs();
    this.cardLaneDone = false;
    this.hashes ??=
      this.deps.hashes ??
      (await HashPool.create({
        slotSize: this.cfg.blockSizeBytes,
        copySlots: this.cfg.blocksInFlight,
        backgroundSlots: 2,
        verifySlots: 2,
      }));
    const journal = (this.journal ??= new Journal(
      this.deps.journalDir,
      this.plan.sessionId,
      this.deps.guard,
    ));
    this.batcher ??= new CommitBatcher({
      io: this.io,
      sink: this.deps.sink,
      journal,
      jobId: this.jobId,
      batchFiles: this.cfg.batchFiles,
      batchMs: this.cfg.batchMs,
      onCommitted: (entries) => {
        this.onCommitted(entries);
      },
      onError: (e) => {
        void this.failFromError(e);
      },
    });
    if (first) {
      journal.append({
        t: 'job',
        jobId: this.jobId,
        planId: this.plan.planId,
        planHash: this.plan.planHash,
        sessionId: this.plan.sessionId,
        destinations: this.plan.destinations.map((d) => ({
          destinationId: d.destinationId,
          root: d.root,
        })),
        at: this.clock.nowUtcIso(),
      });
    }
    this.setState('running');
    this.deps.preventSleep?.(true);
    try {
      if (first) await this.loadVerified();
      else await this.prepareResume();
      this.chooseInitialMode();
      this.buildQueues();
      await Promise.all([this.cardLane(), this.backgroundLane()]);
    } catch (e) {
      await this.failFromError(e);
    }
    // Queued verifications see the abort and return; a running one finishes its rename first.
    await Promise.all([...this.verifyQueues.values()].map((q) => q.idle()));
    try {
      await this.batcher.flush();
    } catch (e) {
      await this.failFromError(e);
    }
    this.deps.preventSleep?.(false);
    const reason = this.currentStop();
    if (reason && reason !== 'cancel') {
      await this.cleanupParts();
      this.setState(reason === 'source-gone' ? 'interrupted' : 'paused', reason, this.stopMessage);
      return this.summary();
    }
    if (!reason) this.releaseCard();
    await this.cleanupParts();
    await this.finish();
    return this.summary();
  }

  private async finish(): Promise<void> {
    const failed = this.targets.some(
      (t) => (t.status === 'Failed' || t.status === 'Unreadable') && t.dest.state !== 'behind',
    );
    const journal = this.journal;
    if (journal) {
      this.mhlResults = await writeSessionMhl({
        journal,
        jobId: this.jobId,
        guard: this.deps.guard,
        creator: this.deps.mhlCreator ?? {
          tool: 'dit-ingest',
          version: '0.0.0',
          hostname: os.hostname(),
        },
        nowUtc: this.clock.nowUtcIso(),
        isAvailable: (id) => this.dests.get(id)?.state !== 'gone',
      });
      for (const r of this.mhlResults) {
        if (r.manifestPath !== undefined) {
          this.emit({
            type: 'mhl-written',
            jobId: this.jobId,
            destinationId: r.destinationId,
            projectRoot: r.projectRoot,
            manifestPath: r.manifestPath,
            entries: r.entries,
          });
        } else {
          this.alert(
            'warning',
            'MHL_WRITE_FAILED',
            `ASC MHL generation not written: ${r.error ?? ''}`,
            undefined,
            r.destinationId,
          );
        }
      }
    }
    this.setState(this.stopReason === 'cancel' ? 'cancelled' : failed ? 'failed' : 'completed');
    this.progress.stop();
    this.batcher?.stopTimer();
    this.journal?.close();
    this.journal = undefined;
    if (!this.deps.hashes) await this.hashes?.close();
    this.hashes = undefined;
  }

  private stop(reason: StopReason, message?: string): void {
    if (this.stopReason === undefined || reason === 'cancel') {
      this.stopReason = reason;
      this.stopMessage = message;
    }
    this.abort.abort();
    this.pulse();
  }

  /** Job-level errors pause/interrupt the job; anything unexpected pauses it too (never a silent failure). */
  private failFromError(e: unknown): Promise<void> {
    if (e instanceof AbortedError) return Promise.resolve();
    if (isDitError(e) && isJobLevel(e)) {
      const reason: StopReason =
        e.code === 'NO_SPACE'
          ? 'no-space'
          : e.code === 'DESTINATION_GONE'
            ? 'destination-gone'
            : 'source-gone';
      const destId = e.details.destinationId;
      if (typeof destId === 'string' && e.code === 'DESTINATION_GONE') {
        const d = this.dests.get(destId);
        if (d) {
          d.lost = true;
          if (d.state === 'active') d.state = 'gone';
        }
      }
      this.alert(
        'error',
        e.code,
        e.message,
        undefined,
        typeof destId === 'string' ? destId : undefined,
      );
      this.stop(reason, e.message);
    } else {
      this.alert('error', isDitError(e) ? e.code : 'INTERNAL', messageOf(e));
      this.stop('commit-failed', messageOf(e));
    }
    return Promise.resolve();
  }

  // ---------------------------------------------------------------- setup

  private async loadVerified(): Promise<void> {
    for (const t of this.targets) {
      if (await this.deps.sink.isVerified(t.item.itemId, t.target.destinationId)) {
        t.skipped = true;
        t.committed = true;
        t.status = 'Verified';
      }
    }
  }

  private async prepareResume(): Promise<void> {
    await this.cleanupParts();
    if (this.parts.size > 0)
      throw new DitError('DESTINATION_GONE', 'temp files cannot be removed yet', {
        parts: [...this.parts],
      });
    const batcher = this.batcherOrThrow();
    const lost = new Set(
      [...this.dests.values()].filter((d) => d.lost).map((d) => d.dest.destinationId),
    );
    for (const entry of batcher.take((e) => lost.has(e.info.record.destinationId))) {
      const t = this.byItem
        .get(entry.info.record.itemId)
        ?.find((x) => x.target.destinationId === entry.info.record.destinationId);
      if (await this.isIntact(entry)) {
        await batcher.add(entry);
        continue;
      }
      if (entry.info.record.alreadyPresent !== true) await this.demote(entry);
      if (t) {
        t.finalAbs = undefined;
        t.record = undefined;
      }
    }
    for (const d of this.dests.values()) {
      d.lost = false;
      if (d.state === 'gone' || d.state === 'suspended') d.state = 'active';
      d.consecutiveFailures = 0;
    }
    await batcher.flush();
    for (const t of this.targets) {
      if (!isSettled(t)) {
        t.status = 'Pending';
        t.copiedBytes = 0;
      }
    }
  }

  private async isIntact(entry: BatchEntry): Promise<boolean> {
    try {
      const r = await hashFileUncached(
        this.io,
        this.hashesOrThrow(),
        this.hashesOrThrow().verifySlots,
        entry.finalAbs,
        this.abort.signal,
      );
      return r.xxh128 === entry.info.record.xxh128 && r.sizeBytes === entry.info.record.sizeBytes;
    } catch {
      return false;
    }
  }

  /** Our own final-named file failed re-verification after the destination came back: back to a temp file, removed. */
  private async demote(entry: BatchEntry): Promise<void> {
    const part = nodePath.join(nodePath.dirname(entry.finalAbs), newPartName(this.io.partStyle));
    try {
      await this.io.stat(entry.finalAbs);
    } catch {
      return; // the rename never reached the disk
    }
    this.journalOrThrow().append({ t: 'demoted', jobId: this.jobId, final: entry.finalAbs });
    this.parts.add(part);
    await this.io.renameNoReplace(entry.finalAbs, part);
    await removePart(this.ctxBase(), part);
    this.alert(
      'warning',
      'HASH_MISMATCH',
      'a file written before the destination was lost did not re-verify; it will be copied again',
      entry.info.record.itemId,
      entry.info.record.destinationId,
    );
  }

  private async cleanupParts(): Promise<void> {
    for (const p of [...this.parts]) await removePart(this.ctxBase(), p);
  }

  private chooseInitialMode(): void {
    if (this.modeDecided) return;
    const active = [...this.dests.values()].filter((d) => d.state !== 'behind');
    if (this.plan.mode === 'cascade' && active.length > 1) {
      const best = Math.max(...active.map((d) => KIND_RANK[d.dest.deviceKind] ?? 2));
      let primary = active.filter((d) => (KIND_RANK[d.dest.deviceKind] ?? 2) === best);
      if (primary.length === active.length) primary = active.slice(0, 1);
      this.setMode(
        'cascade',
        primary.map((d) => d.dest.destinationId),
        {},
      );
    }
    if (this.plan.mode !== 'auto' || active.length < 2) this.modeDecided = true;
  }

  private setMode(mode: TransferMode, primary: string[], measured: Record<string, number>): void {
    this.mode = mode;
    this.modeDecided = true;
    this.secondary.clear();
    if (mode === 'cascade')
      for (const d of this.dests.keys()) if (!primary.includes(d)) this.secondary.add(d);
    this.emit({
      type: 'mode',
      jobId: this.jobId,
      mode,
      primary,
      secondary: [...this.secondary],
      measuredMBps: measured,
    });
  }

  /** auto: after the measuring window, cascade when one destination writes much slower than the fastest. */
  private maybeDecideMode(): void {
    if (
      this.modeDecided ||
      this.clock.monotonicMs() - this.runStartMs < (this.deps.autoMeasureMs ?? 3000)
    )
      return;
    const active = [...this.dests.values()].filter((d) => d.state === 'active' && d.writeMs > 0);
    if (active.length < 2) return;
    const rates: Record<string, number> = {};
    for (const d of active) rates[d.dest.destinationId] = d.writeBytes / 1e3 / d.writeMs; // MB/s
    const max = Math.max(...Object.values(rates));
    const ratio = this.deps.cascadeRatio ?? 0.5;
    const primary = Object.keys(rates).filter((id) => (rates[id] ?? 0) >= ratio * max);
    this.setMode(primary.length < active.length ? 'cascade' : 'parallel', primary, rates);
  }

  private buildQueues(): void {
    this.cardQueue = [];
    this.bgQueue = [];
    this.bgQueued.clear();
    for (const item of this.plan.items) {
      const ts = this.byItem.get(item.itemId) ?? [];
      if (ts.some((t) => !isSettled(t))) this.cardQueue.push({ item, targets: ts, via: 'card' });
      this.queueBackground(item.itemId);
    }
  }

  // ---------------------------------------------------------------- lanes

  private pulse(): void {
    for (const w of this.waiters.splice(0)) w();
  }

  private changed(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private async cardLane(): Promise<void> {
    const active = new Set<Promise<void>>();
    const track = (p: Promise<void>): void => {
      const q = p
        .catch((e: unknown) => this.failFromError(e))
        .finally(() => {
          active.delete(q);
          this.pulse();
        });
      active.add(q);
    };
    while (!this.isAborted()) {
      const unit = this.cardQueue.shift();
      if (!unit) {
        if (active.size === 0 && this.cardOutstanding === 0) break;
        await this.changed();
        continue;
      }
      this.maybeDecideMode();
      if (unit.item.sizeBytes >= this.cfg.smallFileThresholdBytes) {
        while (active.size > 0 && !this.isAborted()) await this.changed();
        if (this.isAborted()) {
          this.cardQueue.unshift(unit);
          break;
        }
        track(this.processUnit(unit));
        while (active.size > 0 && !this.isAborted()) await this.changed();
      } else {
        while (active.size >= this.cfg.smallFileParallelism && !this.isAborted())
          await this.changed();
        track(this.processUnit(unit));
      }
    }
    await Promise.allSettled([...active]);
    if (this.isAborted()) return;
    this.cardLaneDone = true;
    this.pulse();
    await this.batcherOrThrow().flush();
    this.releaseCard();
  }

  private async backgroundLane(): Promise<void> {
    while (!this.isAborted()) {
      const unit = this.bgQueue.shift();
      if (!unit) {
        if (this.cardLaneDone && this.bgOutstanding === 0) break;
        await this.changed();
        continue;
      }
      try {
        await this.processUnit(unit);
      } catch (e) {
        await this.failFromError(e);
      }
    }
  }

  private releaseCard(): void {
    if (this.cardReleased || !this.cardLaneDone) return;
    this.cardReleased = true;
    const primary = [...this.dests.values()].filter(
      (d) => d.state !== 'behind' && !this.secondary.has(d.dest.destinationId),
    );
    const allVerified = this.targets
      .filter((t) => primary.includes(t.dest))
      .every((t) => t.committed);
    this.emit({
      type: 'card-released',
      jobId: this.jobId,
      primaryDestinationIds: primary.map((d) => d.dest.destinationId),
      allVerified,
    });
  }

  /** Targets of `item` that the card lane copies now (cascade defers secondaries to the background lane). */
  private cardTargets(unit: WorkUnit): TargetState[] {
    const open = unit.targets.filter((t) => !isSettled(t) && t.dest.state === 'active');
    if (this.secondary.size === 0) return open;
    const primaryAlive = unit.targets.some(
      (t) =>
        !this.secondary.has(t.target.destinationId) &&
        !t.skipped &&
        t.status !== 'Failed' &&
        t.status !== 'Unreadable' &&
        t.dest.state !== 'behind',
    );
    return primaryAlive ? open.filter((t) => !this.secondary.has(t.target.destinationId)) : open;
  }

  private queueBackground(itemId: string): void {
    if (this.secondary.size === 0 || this.bgQueued.has(itemId)) return;
    const ts = this.byItem.get(itemId) ?? [];
    const primaryDone = ts.find(
      (t) => !this.secondary.has(t.target.destinationId) && t.finalAbs !== undefined,
    );
    const pending = ts.filter((t) => this.secondary.has(t.target.destinationId) && !isSettled(t));
    if (!primaryDone || pending.length === 0) return;
    const item = ts[0]?.item;
    if (!item) return;
    this.bgQueued.add(itemId);
    this.bgQueue.push({ item, targets: pending, via: 'background' });
    this.pulse();
  }

  // ---------------------------------------------------------------- one file

  private async processUnit(unit: WorkUnit): Promise<void> {
    const targets =
      unit.via === 'card'
        ? this.cardTargets(unit)
        : unit.targets.filter((t) => !isSettled(t) && t.dest.state === 'active');
    if (unit.via === 'background') this.bgQueued.delete(unit.item.itemId);
    else this.queueBackground(unit.item.itemId);
    if (targets.length === 0) return;
    const lane = unit.via;
    this.addOutstanding(lane, targets.length);
    try {
      for (const t of targets)
        await this.verifyQueueFor(t).waitBelow(this.deps.verifyBacklogFiles ?? 16);
      for (const t of targets) this.setStatus(t, 'Copying');

      let source: CopySource;
      let expectedHash: string | undefined;
      if (unit.via === 'card') {
        const fresh =
          targets.every((t) => t.attempts === 0) && !this.itemHash.has(unit.item.itemId);
        source = {
          absPath: unit.item.sourceAbsPath,
          root: sourceRootOf(unit.item, nodePath.sep),
          expected: fresh ? { sizeBytes: unit.item.sizeBytes, mtimeMs: unit.item.mtimeMs } : null,
        };
        expectedHash = this.itemHash.get(unit.item.itemId);
      } else {
        const primary = (this.byItem.get(unit.item.itemId) ?? []).find(
          (t) => !this.secondary.has(t.target.destinationId) && t.finalAbs !== undefined,
        );
        if (!primary?.finalAbs || !primary.record)
          throw new DitError('INTERNAL', 'cascade source missing', { itemId: unit.item.itemId });
        source = { absPath: primary.finalAbs, root: primary.dest.dest.root, expected: null };
        expectedHash = primary.record.xxh128; // the ORIGINAL card hash
      }

      const partTargets: PartTarget[] = targets.map((t) => ({
        itemId: t.item.itemId,
        destinationId: t.target.destinationId,
        destRoot: t.target.destRoot,
        finalAbs: nodePath.join(t.target.destRoot, ...t.target.relPath.split('/')),
      }));
      let outcome;
      for (let restarts = 0; ; restarts++) {
        try {
          outcome = await copyToParts(this.copyContext(lane), source, partTargets);
          break;
        } catch (e) {
          if (
            isDitError(e, 'SOURCE_CHANGED') &&
            e.details.phase === 'copy' &&
            restarts < (this.deps.maxSourceChangeRestarts ?? 3)
          ) {
            for (const t of targets) t.copiedBytes = 0;
            this.alert(
              'warning',
              'SOURCE_CHANGED',
              'source changed during copy; restarting the file',
              unit.item.itemId,
            );
            continue;
          }
          if (
            unit.via === 'background' &&
            isDitError(e, 'SOURCE_GONE') &&
            e.details.scope === 'device'
          ) {
            const primary = (this.byItem.get(unit.item.itemId) ?? []).find(
              (t) => t.finalAbs === source.absPath,
            );
            throw new DitError(
              'DESTINATION_GONE',
              'the destination holding the cascade source disappeared',
              {
                destinationId: primary?.target.destinationId,
                destRoot: source.root,
              },
            );
          }
          if (e instanceof AbortedError || (isDitError(e) && isJobLevel(e))) throw e;
          for (const t of targets)
            this.terminal(t, isDitError(e, 'UNREADABLE') ? 'Unreadable' : 'Failed', e);
          return;
        }
      }

      if (expectedHash === undefined) {
        this.itemHash.set(unit.item.itemId, outcome.xxh128);
        expectedHash = outcome.xxh128;
      }
      const byDest = new Map(targets.map((t) => [t.target.destinationId, t]));
      for (const f of outcome.failed) {
        const t = byDest.get(f.target.destinationId);
        if (t) this.attemptFailed(t, f.error, lane);
      }
      for (const w of outcome.written) {
        const t = byDest.get(w.target.destinationId);
        if (!t) continue;
        if (outcome.xxh128 !== expectedHash) {
          await removePart(this.ctxBase(), w.partAbs);
          const msg =
            unit.via === 'background'
              ? 'the verified copy read back differently from the card hash'
              : 'the source returned different data than in an earlier read';
          this.attemptFailed(
            t,
            new DitError('HASH_MISMATCH', msg, { itemId: t.item.itemId }),
            lane,
          );
          continue;
        }
        this.enqueueVerify(t, w, outcome.sizeBytes, expectedHash, lane);
      }
    } catch (e) {
      for (const t of targets) if (!isSettled(t) && t.status === 'Copying') t.status = 'Pending';
      throw e;
    } finally {
      this.addOutstanding(lane, -targets.length); // verifications hold their own count
    }
  }

  private enqueueVerify(
    t: TargetState,
    part: WrittenPart,
    sizeBytes: number,
    expectedHash: string,
    lane: WorkUnit['via'],
  ): void {
    this.setStatus(t, 'Verifying');
    this.addOutstanding(lane, 1);
    const signal = this.abort.signal;
    this.verifyQueueFor(t).push(async () => {
      try {
        if (signal.aborted) throw new AbortedError();
        const r = await hashFileUncached(
          this.io,
          this.hashesOrThrow(),
          this.hashesOrThrow().verifySlots,
          part.partAbs,
          signal,
        );
        if (r.xxh128 !== expectedHash || r.sizeBytes !== sizeBytes) {
          this.setStatus(t, 'Mismatch');
          await removePart(this.ctxBase(), part.partAbs);
          this.attemptFailed(
            t,
            new DitError('HASH_MISMATCH', 'destination does not match the source hash', {
              itemId: t.item.itemId,
              expected: expectedHash,
              got: r.xxh128,
            }),
            lane,
          );
          return;
        }
        this.journalOrThrow().append({
          t: 'verified',
          jobId: this.jobId,
          itemId: t.item.itemId,
          destinationId: t.target.destinationId,
          xxh128: expectedHash,
        });
        const record: VerifiedRecord = {
          itemId: t.item.itemId,
          destinationId: t.target.destinationId,
          relPath: t.target.relPath,
          xxh128: expectedHash,
          sizeBytes,
          verifiedAtUtc: this.clock.nowUtcIso(),
          sourceRelPath: t.item.sourceRelPath,
          collisionSuffixed: false,
          cacheBypassed: r.cacheBypassed && part.writerBypassed,
        };
        const fin = await finalizePart(
          {
            ...this.ctxBase(),
            hashes: this.hashesOrThrow(),
            verifySlots: this.hashesOrThrow().verifySlots,
            signal,
          },
          {
            partAbs: part.partAbs,
            destRoot: t.target.destRoot,
            projectRelRoot: t.projectRelRoot,
            mtimeMs: t.item.mtimeMs,
            record,
          },
        );
        t.finalAbs = fin.finalAbs;
        t.record = fin.info.record;
        t.dest.consecutiveFailures = 0;
        if (fin.info.record.collisionSuffixed) {
          this.alert(
            'warning',
            'NAME_COLLISION',
            `name taken at destination; saved as ${fin.info.record.relPath}`,
            t.item.itemId,
            t.target.destinationId,
          );
        }
        this.queueBackground(t.item.itemId);
        await this.batcherOrThrow().add({ finalAbs: fin.finalAbs, info: fin.info });
      } catch (e) {
        if (t.finalAbs === undefined && t.status !== 'Mismatch') t.status = 'Pending';
        if (e instanceof AbortedError) return;
        if (isDitError(e) && isJobLevel(e)) {
          await this.failFromError(e);
          return;
        }
        // An unexpected verify-side error on a present destination counts as a failed attempt.
        await removePart(this.ctxBase(), part.partAbs);
        this.attemptFailed(t, e, lane);
      } finally {
        this.addOutstanding(lane, -1);
        this.progress.touch();
      }
    });
  }

  /** A failed copy/verify attempt: retry (≤ verifyRetries) or Failed + alert; suspend the destination after repeated failures. */
  private attemptFailed(t: TargetState, e: unknown, lane: WorkUnit['via']): void {
    t.attempts++;
    t.copiedBytes = 0;
    if (t.attempts <= this.cfg.verifyRetries) {
      this.setStatus(t, 'Mismatch');
      const unit: WorkUnit = { item: t.item, targets: [t], via: lane };
      if (lane === 'card') this.cardQueue.unshift(unit);
      else this.bgQueue.unshift(unit);
      this.pulse();
      return;
    }
    this.terminal(t, 'Failed', e);
    t.dest.consecutiveFailures++;
    if (
      t.dest.consecutiveFailures >= this.cfg.suspendAfterConsecutiveFailures &&
      t.dest.state === 'active'
    ) {
      t.dest.state = 'suspended';
      this.emit({
        type: 'destination-suspended',
        jobId: this.jobId,
        destinationId: t.target.destinationId,
        failures: t.dest.consecutiveFailures,
      });
      this.stop(
        'destination-suspended',
        `destination ${t.target.destinationId} failed ${String(t.dest.consecutiveFailures)} files in a row`,
      );
    }
  }

  private terminal(t: TargetState, status: 'Failed' | 'Unreadable', e: unknown): void {
    const code = isDitError(e) ? e.code : 'INTERNAL';
    t.failureCode = code;
    this.setStatus(t, status);
    this.journalOrThrow().append({
      t: 'failed',
      jobId: this.jobId,
      itemId: t.item.itemId,
      destinationId: t.target.destinationId,
      status,
      code,
    });
    this.alert(
      'error',
      code,
      `${status}: ${t.item.sourceRelPath} → ${t.target.destinationId}: ${messageOf(e)}`,
      t.item.itemId,
      t.target.destinationId,
    );
    this.queueSecondaryFromCard(t);
  }

  /** Cascade: the primary copy failed, so the secondary target is copied straight from the card. */
  private queueSecondaryFromCard(failedPrimary: TargetState): void {
    if (this.secondary.size === 0 || this.secondary.has(failedPrimary.target.destinationId)) return;
    const ts = this.byItem.get(failedPrimary.item.itemId) ?? [];
    const rest = ts.filter(
      (t) =>
        this.secondary.has(t.target.destinationId) &&
        !isSettled(t) &&
        t.status !== 'Copying' &&
        t.status !== 'Verifying',
    );
    if (rest.length > 0) {
      this.cardQueue.unshift({ item: failedPrimary.item, targets: rest, via: 'card' });
      this.pulse();
    }
  }

  private onCommitted(entries: BatchEntry[]): void {
    for (const e of entries) {
      const t = this.byItem
        .get(e.info.record.itemId)
        ?.find((x) => x.target.destinationId === e.info.record.destinationId);
      if (!t) continue;
      t.committed = true;
      this.setStatus(t, 'Verified');
    }
  }

  // ---------------------------------------------------------------- helpers

  private addOutstanding(lane: WorkUnit['via'], n: number): void {
    if (lane === 'card') this.cardOutstanding += n;
    else this.bgOutstanding += n;
    if (n < 0) this.pulse();
  }

  private verifyQueueFor(t: TargetState): TaskQueue {
    const key = t.dest.dest.physicalDiskKey ?? `dest:${t.target.destinationId}`;
    let q = this.verifyQueues.get(key);
    if (!q) {
      q = new TaskQueue(t.dest.dest.deviceKind === 'hdd' ? 1 : 2);
      this.verifyQueues.set(key, q);
    }
    return q;
  }

  private copyContext(lane: WorkUnit['via']): CopyContext {
    const hashes = this.hashesOrThrow();
    const slots: SlotPool = lane === 'card' ? hashes.copySlots : hashes.backgroundSlots;
    return {
      ...this.ctxBase(),
      hashes,
      slots,
      tuning: {
        blockSize: this.cfg.blockSizeBytes,
        readRetryDelaysMs: this.cfg.readRetryDelaysMs,
        fallbackBlockSizes: this.cfg.fallbackBlockSizes,
      },
      clock: this.clock,
      signal: this.abort.signal,
      onBytes: (target, bytes, ms) => {
        const d = this.dests.get(target.destinationId);
        if (d) {
          d.writeBytes += bytes;
          d.writeMs += ms;
        }
        const t = this.byItem
          .get(target.itemId)
          ?.find((x) => x.target.destinationId === target.destinationId);
        if (t) t.copiedBytes += bytes;
        this.progress.touch();
      },
    };
  }

  private ctxBase(): { io: IoProvider; journal: Journal; jobId: string; parts: Set<string> } {
    return { io: this.io, journal: this.journalOrThrow(), jobId: this.jobId, parts: this.parts };
  }

  private setState(state: JobState, reason?: StopReason, message?: string): void {
    this.state = state;
    const rec = reason === undefined ? {} : { reason };
    this.journal?.append({
      t: 'state',
      jobId: this.jobId,
      state,
      ...rec,
      at: this.clock.nowUtcIso(),
    });
    this.journal?.sync();
    const ev: EngineEvent = {
      type: 'state',
      jobId: this.jobId,
      state,
      ...(reason !== undefined && reason !== 'cancel' ? { reason } : {}),
      ...(message !== undefined ? { message } : {}),
    };
    this.emit(ev);
    this.progress.flush();
  }

  private setStatus(t: TargetState, status: FileStatus): void {
    t.status = status;
    this.progress.fileStatus({
      itemId: t.item.itemId,
      destinationId: t.target.destinationId,
      status,
    });
  }

  private alert(
    severity: 'warning' | 'error',
    code: string,
    message: string,
    itemId?: string,
    destinationId?: string,
  ): void {
    this.deps.logger?.warn({ jobId: this.jobId, code, itemId, destinationId }, message);
    this.emit({
      type: 'alert',
      jobId: this.jobId,
      severity,
      code,
      message,
      ...(itemId !== undefined ? { itemId } : {}),
      ...(destinationId !== undefined ? { destinationId } : {}),
    });
  }

  private emit(e: EngineEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        // a listener must never break the copy
      }
    }
  }

  private sourceRoots(): string[] {
    return [
      ...new Set(
        this.plan.items
          .map((i) => sourceRootOf(i, nodePath.sep))
          .filter((r): r is string => r !== null),
      ),
    ];
  }

  private async mustExist(path: string, code: 'SOURCE_GONE' | 'DESTINATION_GONE'): Promise<void> {
    try {
      await this.io.stat(path);
    } catch (e) {
      throw new DitError(
        code,
        code === 'SOURCE_GONE' ? 'source is not connected' : 'destination is not connected',
        { path },
        { cause: e },
      );
    }
  }

  // Read through methods: these change in callbacks, which TypeScript's narrowing cannot see.
  private isAborted(): boolean {
    return this.abort.signal.aborted;
  }

  private currentStop(): StopReason | undefined {
    return this.stopReason;
  }

  private hashesOrThrow(): HashPool {
    if (!this.hashes) throw new DitError('INTERNAL', 'hash pool not started');
    return this.hashes;
  }

  private journalOrThrow(): Journal {
    if (!this.journal) throw new DitError('INTERNAL', 'journal not open');
    return this.journal;
  }

  private batcherOrThrow(): CommitBatcher {
    if (!this.batcher) throw new DitError('INTERNAL', 'batcher not ready');
    return this.batcher;
  }
}
