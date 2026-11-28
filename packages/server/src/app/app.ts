import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  ApiPlan,
  CardId,
  CardsResponse,
  CreateProjectRequest,
  Destination,
  DriveId,
  DrivesResponse,
  IsoUtc,
  Job,
  JobSummary as ApiJobSummary,
  PatchPlanRequest,
  Project,
  ProjectId,
  ProjectSettings,
  PutTemplateRequest,
  ServerEvent,
  SingleCopySummary,
  Source,
  StatusResponse,
  StoredDrive,
  Template,
  UpdateProjectRequest,
  VolumeInfo,
} from '@dit/shared';
import { systemClock, type Clock } from '../clock/index.js';
import { loadConfig, resolveAppPaths, type AppConfig, type AppPaths } from '../config/index.js';
import {
  createDeviceService,
  type DeviceEntry,
  type DeviceService,
} from '../devices/device-service.js';
import { createDriveFile, readDriveFile } from '../devices/drive-file.js';
import { createWriteGuard, type WriteGuard } from '../devices/write-guard.js';
import { DitError } from '../errors/index.js';
import { xxh128Hex } from '../hash/index.js';
import type { AppLogger } from '../log/index.js';
import { MetadataReader, loadCameraNames } from '../metadata/index.js';
import type { MhlCreator } from '../mhl/index.js';
import {
  BUILTIN_TEMPLATES,
  parseTemplate,
  projectMonthLabel,
  type FolderTemplate,
} from '../naming/index.js';
import { createNotifier, type Notifier } from '../notify/index.js';
import { getPlatformProvider, type PlatformProvider, type SleepHandle } from '../platform/index.js';
import {
  applyEdits,
  approvePlan as freezePlan,
  buildPlan as plannerBuild,
  registryViewOf,
  type DestinationInfo,
  type PlannerPlan,
} from '../planner/index.js';
import { Catalog, DriveRegistry } from '../registry/index.js';
import { classify, accounting as scanAccounting, scanSource } from '../scan/index.js';
import { listVerifiedCopies } from '../verify/index.js';
import { validateZones } from '../time/index.js';
import {
  allCopies,
  cardHealthOf,
  singleCopyOf,
  type CardFile,
  type CopyRun,
  type SyncedCopy,
  type DriveProbe,
  type ItemCopies,
} from './card-copies.js';
import { copyRunOf } from './copy-runs.js';
import { toApiPlan, toDomainEdits, type PlanMeta } from './plan-map.js';
import { ProgressModel } from './progress.js';
import { StateStore, createJsonIdentityStore, writeJsonAtomic } from './store.js';
import {
  cloudSyncFolderOf,
  destinationWarnings,
  folderDestinationKey,
  folderSourceKey,
  volumeForFolder,
} from './volumes.js';
import type { CardHealth, Category, FrozenPlan } from '@dit/shared';
import { AppPersistence } from './persist.js';
import { autoResume, restoreAtStartup } from './resume.js';

/** Server event without the per-connection fields (`seq`, `at`), which the WS hub adds. */
export type AppEvent = ServerEvent extends infer E
  ? E extends ServerEvent
    ? Omit<E, 'seq' | 'at'>
    : never
  : never;

export interface AppOptions {
  paths?: AppPaths;
  config?: AppConfig;
  provider?: PlatformProvider;
  logger: AppLogger;
  notifier?: Notifier;
  clock?: Clock;
  version?: string;
}

/** A destination the app can write to: a DIT drive volume or a registered folder destination. */
export interface DestRuntime {
  driveId: DriveId;
  name: string;
  root: string;
  volume: VolumeInfo;
  isFolder: boolean;
}

export interface SourceRuntime {
  volumeKey: string;
  kind: 'card' | 'folder';
  root: string;
  label: string;
  volume: VolumeInfo;
  entry: DeviceEntry | null;
}

interface ScanInfo {
  state: Source['scan']['state'];
  fileCount: number;
  totalBytes: number;
  cameras: string[];
  byCategory: Source['scan']['byCategory'];
  byExtension: Source['scan']['byExtension'];
  firstCaptureLocal: string | null;
  lastCaptureLocal: string | null;
  scannedAt: IsoUtc | null;
  error: string | null;
}

export interface PlanEntry {
  plan: PlannerPlan | FrozenPlan;
  meta: PlanMeta;
  roots: Record<string, string>;
}

export interface JobRecord {
  job: Omit<Job, 'progress'>;
  model: ProgressModel;
  sourceVolumeKeys: string[];
  control: { pause(): Promise<void>; resume(): Promise<void>; cancel(): Promise<void> } | null;
  /** Verified copies by item (G7: card health and the single-copy banner). */
  copies: Map<string, ItemCopies>;
  timer: NodeJS.Timeout | null;
  lastEmit: number;
}

const NOT_SCANNED: ScanInfo = {
  state: 'not-scanned',
  fileCount: 0,
  totalBytes: 0,
  cameras: [],
  byCategory: [],
  byExtension: [],
  firstCaptureLocal: null,
  lastCaptureLocal: null,
  scannedAt: null,
  error: null,
};

const TEMPLATE_WORD: Record<ProjectSettings['template'], string> = {
  trip: 'Trip',
  event: 'Event',
  project: 'Project',
};

/**
 * The engine process: owns configuration, the device service and write guard, the catalog and drive
 * registries, plans, jobs and reports. HTTP/WS adapters (src/api) are thin layers over it.
 */
export class App {
  readonly paths: AppPaths;
  readonly config: AppConfig;
  readonly provider: PlatformProvider;
  readonly logger: AppLogger;
  readonly notifier: Notifier;
  readonly clock: Clock;
  readonly version: string;
  readonly startedAt: IsoUtc;
  readonly events = new EventEmitter<{ event: [AppEvent] }>();
  readonly guard: WriteGuard;
  readonly devices: DeviceService;
  readonly catalog: Catalog;
  readonly state: StateStore;
  readonly persist: AppPersistence;
  readonly metadata = new MetadataReader();
  readonly plans = new Map<string, PlanEntry>();
  readonly jobs = new Map<string, JobRecord>();
  /** Copies made by ingest jobs that ended before this engine run. */
  readonly pastRuns: CopyRun[] = [];
  /** Verified copies made by Sync, by content hash. */
  readonly #synced = new Map<string, SyncedCopy[]>();
  readonly mhlCreator: MhlCreator;
  readonly #registries = new Map<string, { root: string; reg: DriveRegistry }>();
  readonly #scans = new Map<string, ScanInfo>();
  /** Media files of each card as last read in this engine run. */
  readonly #cardFiles = new Map<string, { generation: number; files: CardFile[] }>();
  /** Connected destinations as of the last `destRuntimes()`. */
  #destCache = new Map<string, DestRuntime>();
  readonly #savedDrives = new Set<string>();
  readonly #thumbs = new Map<string, string>();
  #sleep: SleepHandle | null = null;
  #sleepHolders = 0;

  private constructor(opts: Required<Omit<AppOptions, 'notifier'>> & { notifier: Notifier }) {
    this.paths = opts.paths;
    this.config = opts.config;
    this.provider = opts.provider;
    this.logger = opts.logger;
    this.notifier = opts.notifier;
    this.clock = opts.clock;
    this.version = opts.version;
    this.startedAt = this.clock.nowUtcIso() as IsoUtc;
    this.mhlCreator = { tool: 'dit-ingest', version: this.version, hostname: os.hostname() };
    let folderSources: () => string[] = () => [];
    let deviceSources: () => string[] = () => [];
    this.guard = createWriteGuard(() => [...deviceSources(), ...folderSources()]);
    fs.mkdirSync(this.paths.dataDir, { recursive: true });
    this.state = new StateStore(nodePath.join(this.paths.dataDir, 'state.json'), this.guard);
    folderSources = () => this.state.get().folderSources;
    this.persist = new AppPersistence(this.paths.dataDir, this.guard);
    this.catalog = Catalog.open({
      path: this.paths.catalogDb,
      guard: this.guard,
      clock: this.clock,
    });
    const identity = createJsonIdentityStore(
      nodePath.join(this.paths.dataDir, 'cards.json'),
      this.guard,
      (card) => {
        this.catalog.cards.save(card);
      },
    );
    this.devices = createDeviceService({
      provider: this.provider,
      identity: { store: identity, hashHex: xxh128Hex },
      nowIso: () => this.clock.nowUtcIso(),
    });
    deviceSources = () => this.devices.sourcePaths();
    this.devices.on((e) => {
      void this.#onDeviceEvent(e.type, e.entry);
    });
  }

  static async create(opts: AppOptions): Promise<App> {
    const paths = opts.paths ?? resolveAppPaths();
    const config = opts.config ?? (await loadConfig(paths));
    const app = new App({
      paths,
      config,
      provider: opts.provider ?? getPlatformProvider(),
      logger: opts.logger,
      notifier: opts.notifier ?? createNotifier({ logger: opts.logger }),
      clock: opts.clock ?? systemClock,
      version: opts.version ?? '0.0.0',
    });
    try {
      await app.devices.start();
    } catch (e) {
      app.logger.warn(
        { err: (e as Error).message },
        'volume listing failed; continuing with folder sources only',
      );
    }
    await restoreAtStartup(app);
    return app;
  }

  async close(): Promise<void> {
    for (const r of this.jobs.values()) {
      if (r.job.state === 'running' && r.control !== null)
        await r.control.pause().catch(() => undefined);
    }
    this.devices.stop();
    await this.metadata.end().catch(() => undefined);
    for (const { reg } of this.#registries.values()) reg.close();
    this.#registries.clear();
    this.catalog.close();
    this.#sleep?.release();
  }

  emit(e: AppEvent): void {
    this.events.emit('event', e);
  }

  now(): IsoUtc {
    return this.clock.nowUtcIso() as IsoUtc;
  }

  // ------------------------------------------------------------------------------------------- devices

  async #onDeviceEvent(type: string, entry: DeviceEntry): Promise<void> {
    try {
      if (type === 'source-inserted') {
        // A card that comes back may hold new shots: what it held before says nothing until it is read.
        const identified = new Set<string>(
          this.devices.list().flatMap((e) => (e.card === null ? [] : [e.card.cardId])),
        );
        for (const id of this.#cardFiles.keys())
          if (!identified.has(id)) this.#cardFiles.delete(id);
        const s = (await this.sources()).find((x) => x.volume.volumeKey === entry.volume.volumeKey);
        if (s) this.emit({ type: 'source.attached', source: s });
        await autoResume(this);
      } else if (type === 'destination-connected') {
        const d = (await this.destinations()).find(
          (x) => x.volume?.volumeKey === entry.volume.volumeKey,
        );
        if (d) this.emit({ type: 'destination.attached', destination: d });
        await autoResume(this);
      } else {
        const driveId = entry.drive?.driveId;
        if (driveId !== undefined) this.#closeRegistry(driveId);
        this.emit({ type: 'device.detached', volumeKey: entry.volume.volumeKey });
      }
    } catch (e) {
      this.logger.warn({ err: (e as Error).message }, 'device event handling failed');
    }
  }

  /** Every attached source: inserted cards and registered folder sources. */
  sourceRuntimes(): SourceRuntime[] {
    const vols = this.devices.list().map((e) => e.volume);
    const cards: SourceRuntime[] = this.devices
      .list()
      .filter((e) => e.role === 'source-candidate')
      .map((e) => ({
        volumeKey: e.volume.volumeKey,
        kind: 'card',
        root: e.volume.mountPath,
        label: e.card?.shortLabel ?? e.volume.label ?? e.volume.volumeKey,
        volume: e.volume,
        entry: e,
      }));
    const folders: SourceRuntime[] = this.state
      .get()
      .folderSources.filter((p) => fs.existsSync(p))
      .map((p) => {
        const key = folderSourceKey(p);
        const label = nodePath.basename(p) || p;
        return {
          volumeKey: key,
          kind: 'folder',
          root: p,
          label,
          volume: volumeForFolder(p, key, label, vols),
          entry: null,
        };
      });
    return [...cards, ...folders];
  }

  #toSource(s: SourceRuntime): Source {
    const scan = this.#scans.get(s.volumeKey) ?? NOT_SCANNED;
    const card = s.entry?.card ?? null;
    return {
      volume: s.volume,
      sourceKind: s.kind,
      folderPath: s.kind === 'folder' ? s.root : null,
      card:
        card === null
          ? null
          : {
              cardId: card.cardId,
              generation: card.generation,
              recognition: card.recognition,
              shortLabel: card.shortLabel,
              health: this.cardHealth(card.cardId),
            },
      readerName: null,
      scan: {
        ...scan,
        firstCaptureLocal: scan.firstCaptureLocal,
        lastCaptureLocal: scan.lastCaptureLocal,
      },
    };
  }

  sources(): Promise<Source[]> {
    return Promise.resolve(this.sourceRuntimes().map((s) => this.#toSource(s)));
  }

  /** Connected destinations (DIT drive volumes and folder destinations). */
  async destRuntimes(): Promise<DestRuntime[]> {
    const vols = this.devices.list().map((e) => e.volume);
    const out: DestRuntime[] = [];
    for (const e of this.devices.list()) {
      if (e.role !== 'destination' || e.drive === null) continue;
      out.push({
        driveId: e.drive.driveId,
        name: e.drive.name,
        root: e.volume.mountPath,
        volume: e.volume,
        isFolder: false,
      });
    }
    for (const p of this.state.get().folderDestinations) {
      let drive;
      try {
        drive = await readDriveFile(p);
      } catch {
        drive = null;
      }
      if (drive === null || out.some((d) => d.driveId === drive.driveId)) continue;
      const volume = volumeForFolder(p, folderDestinationKey(drive.driveId), drive.name, vols);
      out.push({ driveId: drive.driveId, name: drive.name, root: p, volume, isFolder: true });
    }
    for (const d of out) this.#rememberDrive(d);
    this.#destCache = new Map(out.map((d) => [d.driveId, d]));
    return out;
  }

  #rememberDrive(d: DestRuntime): void {
    if (this.#savedDrives.has(d.driveId)) return;
    const prev = this.catalog.drives.get(d.driveId);
    const now = this.now();
    const rec: StoredDrive = {
      driveId: d.driveId,
      volumeUuid: d.volume.volumeUuid,
      name: d.name,
      physicalDiskKey: d.volume.physicalDiskKey,
      isNetwork: d.volume.isNetwork,
      createdAt: prev?.createdAt ?? now,
      lastSeenAt: now,
    };
    this.catalog.drives.save(rec);
    this.#savedDrives.add(d.driveId);
  }

  #projectsOnDrive(driveId: string): Destination['projects'] {
    return this.catalog.projects
      .listReplicasByDrive(driveId as DriveId)
      .map((r) => ({ projectId: r.projectId, folderName: r.relPath }));
  }

  async destinations(): Promise<Destination[]> {
    const now = this.now();
    const connected = await this.destRuntimes();
    const out: Destination[] = connected.map((d) => ({
      volume: d.volume,
      driveId: d.driveId,
      name: d.name,
      connected: true,
      warnings: destinationWarnings(d.volume),
      projects: this.#projectsOnDrive(d.driveId),
      lastSeenAt: now,
    }));
    for (const e of this.devices.list()) {
      const v = e.volume;
      if (e.role !== 'unassigned' || v.internal || v.isNetwork || v.readOnly) continue;
      out.push({
        volume: v,
        driveId: null,
        name: v.label ?? v.volumeKey,
        connected: true,
        warnings: destinationWarnings(v),
        projects: [],
        lastSeenAt: now,
      });
    }
    for (const d of this.catalog.drives.list()) {
      if (connected.some((c) => c.driveId === d.driveId)) continue;
      out.push({
        volume: null,
        driveId: d.driveId,
        name: d.name,
        connected: false,
        warnings: [],
        projects: this.#projectsOnDrive(d.driveId),
        lastSeenAt: d.lastSeenAt,
      });
    }
    return out;
  }

  /** Registers a folder (or volume root) as a destination; creates `_DIT/drive.json` when missing. */
  async addDestination(path: string, name?: string): Promise<Destination> {
    const abs = nodePath.resolve(path);
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      throw new DitError('NOT_FOUND', 'Destination folder does not exist', { path: abs });
    }
    if (!st.isDirectory())
      throw new DitError('INVALID_INPUT', 'Destination must be a folder', { path: abs });
    this.guard.assertWritable(nodePath.join(abs, '_DIT')); // G1: never a source
    let drive = await readDriveFile(abs);
    drive ??= await createDriveFile(
      abs,
      { name: name ?? (nodePath.basename(abs) || 'Drive'), volume: { volumeUuid: null } },
      { guard: this.guard, nowIso: () => this.clock.nowUtcIso() },
    );
    const isVolumeRoot = this.devices.list().some((e) => e.volume.mountPath === abs);
    if (!isVolumeRoot && !this.state.get().folderDestinations.includes(abs)) {
      this.state.update((s) => {
        s.folderDestinations.push(abs);
      });
    }
    if (isVolumeRoot) await this.devices.refresh();
    const found = (await this.destinations()).find((d) => d.driveId === drive.driveId);
    if (found === undefined)
      throw new DitError('INTERNAL', 'Destination not visible after registration', { path: abs });
    this.emit({ type: 'destination.attached', destination: found });
    return found;
  }

  registry(driveId: string): DriveRegistry {
    const cached = this.#registries.get(driveId);
    if (cached !== undefined) return cached.reg;
    throw new DitError('DESTINATION_GONE', 'Drive is not connected', { driveId });
  }

  async openRegistry(d: DestRuntime): Promise<DriveRegistry> {
    const cached = this.#registries.get(d.driveId);
    if (cached?.root === d.root) return cached.reg;
    if (cached !== undefined) this.#closeRegistry(d.driveId);
    const ditDir = nodePath.join(d.root, '_DIT');
    this.guard.assertWritable(ditDir); // G1
    await fs.promises.mkdir(ditDir, { recursive: true });
    const reg = DriveRegistry.open({
      driveRoot: d.root,
      driveId: d.driveId,
      isNetwork: d.volume.isNetwork,
      localRegistriesDir: this.paths.localRegistriesDir,
      guard: this.guard,
      clock: this.clock,
    });
    this.#registries.set(d.driveId, { root: d.root, reg });
    return reg;
  }

  #closeRegistry(driveId: string): void {
    const c = this.#registries.get(driveId);
    if (c === undefined) return;
    if ([...this.jobs.values()].some((j) => j.job.state === 'running')) return; // in use; closed on shutdown
    c.reg.close();
    this.#registries.delete(driveId);
  }

  // ------------------------------------------------------------------------------------------- scan

  async scan(
    volumeKeys: readonly string[] | undefined,
    folderPaths: readonly string[] | undefined,
  ): Promise<Source[]> {
    for (const p of folderPaths ?? []) {
      const abs = nodePath.resolve(p);
      let st;
      try {
        st = fs.statSync(abs);
      } catch {
        throw new DitError('NOT_FOUND', 'Folder does not exist', { path: abs });
      }
      if (!st.isDirectory())
        throw new DitError('INVALID_INPUT', 'Folder source must be a directory', { path: abs });
      const dests = await this.destRuntimes();
      if (
        dests.some(
          (d) =>
            abs === d.root ||
            abs.startsWith(d.root + nodePath.sep) ||
            d.root.startsWith(abs + nodePath.sep),
        )
      )
        throw new DitError(
          'DESTINATION_IS_SOURCE',
          'A folder source cannot overlap a destination',
          { path: abs },
        );
      if (!this.state.get().folderSources.includes(abs)) {
        this.state.update((s) => {
          s.folderSources.push(abs);
        });
        const added = this.sourceRuntimes().find((s) => s.root === abs);
        if (added) this.emit({ type: 'source.attached', source: this.#toSource(added) });
      }
    }
    await this.devices.refresh().catch(() => undefined);
    const all = this.sourceRuntimes();
    const wanted =
      volumeKeys !== undefined && volumeKeys.length > 0
        ? volumeKeys.map((k) => {
            const s = all.find((x) => x.volumeKey === k);
            if (s === undefined)
              throw new DitError('NOT_FOUND', 'No attached source with this volume key', {
                volumeKey: k,
              });
            return s;
          })
        : (folderPaths?.length ?? 0) > 0
          ? all.filter((s) => (folderPaths ?? []).some((p) => nodePath.resolve(p) === s.root))
          : all;
    for (const s of wanted) await this.#scanOne(s);
    return this.sourceRuntimes()
      .filter((s) => wanted.some((w) => w.volumeKey === s.volumeKey))
      .map((s) => this.#toSource(s));
  }

  async #scanOne(s: SourceRuntime): Promise<void> {
    this.#scans.set(s.volumeKey, {
      ...(this.#scans.get(s.volumeKey) ?? NOT_SCANNED),
      state: 'scanning',
    });
    this.emit({ type: 'source.updated', source: this.#toSource(s) });
    try {
      if (s.kind === 'card') {
        await this.devices.identifyCard(s.volumeKey).catch((e: unknown) => {
          this.logger.warn(
            { err: (e as Error).message, volumeKey: s.volumeKey },
            'card identification failed',
          );
        });
      }
      const identity = this.devices.list().find((e) => e.volume.volumeKey === s.volumeKey)?.card;
      if (identity) this.#cardFiles.delete(identity.cardId);
      const res = await scanSource(s.root);
      const cls = res.entries.map(classify);
      if (s.kind === 'card' && identity) {
        await this.openCopyDrives(identity.cardId);
        this.#cardFiles.set(identity.cardId, {
          generation: identity.generation,
          // Every media file, plus anything unknown that has content (G7).
          files: res.entries.filter((e, i) => {
            const c = cls[i];
            return (
              c !== undefined &&
              c.excludeReason === undefined &&
              (c.category !== 'other' || e.sizeBytes > 0)
            );
          }),
        });
      }
      const acc = scanAccounting(res.entries, cls);
      const byCategory = (['photo', 'video', 'audio', 'other'] as const)
        .map((category) => {
          const list = res.entries.filter(
            (_, i) => cls[i]?.excludeReason === undefined && cls[i]?.category === category,
          );
          return { category, files: list.length, bytes: list.reduce((n, e) => n + e.sizeBytes, 0) };
        })
        .filter((c) => c.files > 0);
      const extMap = new Map<
        string,
        { ext: string; category: Category; files: number; bytes: number }
      >();
      res.entries.forEach((e, i) => {
        const c = cls[i];
        if (c === undefined || c.excludeReason !== undefined) return;
        const ext = e.ext.toUpperCase();
        const key = `${ext}|${c.category}`;
        const cur = extMap.get(key) ?? { ext, category: c.category, files: 0, bytes: 0 };
        cur.files += 1;
        cur.bytes += e.sizeBytes;
        extMap.set(key, cur);
      });
      const byExtension = [...extMap.values()].sort((a, b) => b.bytes - a.bytes);
      const media = res.entries.filter((_, i) => {
        const c = cls[i];
        return (
          c !== undefined &&
          c.excludeReason === undefined &&
          c.role === 'primary' &&
          (c.category === 'photo' || c.category === 'video')
        );
      });
      const sample =
        media.length <= 400
          ? media
          : media.filter((_, i) => i % Math.ceil(media.length / 200) === 0);
      const meta =
        sample.length === 0 ? [] : await this.metadata.readMetadata(sample.map((e) => e.absPath));
      const cameras = [
        ...new Set(
          meta.flatMap((m) =>
            m.model === null ? [] : [[m.make, m.model].filter(Boolean).join(' ')],
          ),
        ),
      ];
      const times = meta
        .map((m) => m.dateTimeOriginal ?? m.keysCreationDate ?? m.quickTimeCreateDate)
        .flatMap((t) => {
          const mm =
            t === null ? null : /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(t);
          return mm === null
            ? []
            : [
                `${mm[1] ?? ''}-${mm[2] ?? ''}-${mm[3] ?? ''}T${mm[4] ?? ''}:${mm[5] ?? ''}:${mm[6] ?? ''}`,
              ];
        })
        .sort();
      this.#scans.set(s.volumeKey, {
        state: 'scanned',
        fileCount: acc.total,
        totalBytes: res.entries.reduce((n, e) => n + e.sizeBytes, 0),
        cameras,
        byCategory,
        byExtension,
        firstCaptureLocal: times[0] ?? null,
        lastCaptureLocal: times[times.length - 1] ?? null,
        scannedAt: this.now(),
        error:
          res.errors.length > 0 ? `${String(res.errors.length)} entries could not be read` : null,
      });
    } catch (e) {
      this.#scans.set(s.volumeKey, { ...NOT_SCANNED, state: 'error', error: (e as Error).message });
    }
    const fresh = this.sourceRuntimes().find((x) => x.volumeKey === s.volumeKey) ?? s;
    this.emit({ type: 'source.updated', source: this.#toSource(fresh) });
  }

  // ------------------------------------------------------------------------------------------- projects

  #project(id: string): ReturnType<StateStore['get']>['projects'][number] {
    const p = this.state.get().projects.find((x) => x.settings.projectId === id);
    if (p === undefined) throw new DitError('NOT_FOUND', 'Unknown project', { projectId: id });
    return p;
  }

  projectFolderName(s: ProjectSettings): string {
    return `${TEMPLATE_WORD[s.template]} - ${s.name.trim()} - ${projectMonthLabel(s)}`;
  }

  async toApiProject(id: string): Promise<Project> {
    const p = this.#project(id);
    const connected = await this.destRuntimes();
    const replicas = this.catalog.projects.listReplicas(p.settings.projectId);
    let files = 0;
    let bytes = 0;
    const first = replicas.find((r) => connected.some((c) => c.driveId === r.driveId));
    if (first !== undefined) {
      const d = connected.find((c) => c.driveId === first.driveId);
      if (d !== undefined) {
        const copies = listVerifiedCopies(await this.openRegistry(d), d.driveId, first.relPath);
        files = copies.length;
        bytes = copies.reduce((n, c) => n + c.sizeBytes, 0);
      }
    }
    return {
      settings: p.settings,
      folderName: first?.relPath ?? this.projectFolderName(p.settings),
      templateId: p.templateId,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      drives: replicas.map((r) => ({
        driveId: r.driveId,
        name: this.catalog.drives.get(r.driveId)?.name ?? r.driveId,
        connected: connected.some((c) => c.driveId === r.driveId),
      })),
      files,
      bytes,
    };
  }

  async listProjects(): Promise<Project[]> {
    const out: Project[] = [];
    for (const p of this.state.get().projects)
      out.push(await this.toApiProject(p.settings.projectId));
    return out;
  }

  async createProject(req: CreateProjectRequest & { templateId: string }): Promise<Project> {
    const now = this.now();
    const settings: ProjectSettings = {
      projectId: randomUUID() as ProjectId,
      template: req.template,
      name: req.name,
      monthLabel: req.monthLabel ?? null,
      startDate: req.startDate,
      endDate: req.endDate ?? null,
      zones: req.zones.map((z) => ({ zone: z.zone, fromUtc: z.fromUtc as IsoUtc | null })),
      cameraClocks: req.cameraClocks ?? [],
      dayCutoff: req.dayCutoff ?? this.config.naming.dayCutoff,
      renameFiles: req.renameFiles ?? this.config.naming.renameFiles,
      dayNightSplit: req.dayNightSplit ?? { enabled: false, eveningOffsetMinutes: 60 },
      requiredCopies: req.requiredCopies ?? this.config.safety.requiredCopies,
    };
    validateZones(settings.zones);
    this.state.update((s) => {
      s.projects.push({ settings, templateId: req.templateId, createdAt: now, updatedAt: now });
    });
    this.catalog.projects.save({
      projectId: settings.projectId,
      name: settings.name,
      template: settings.template,
      createdAt: now,
    });
    return this.toApiProject(settings.projectId);
  }

  async updateProject(
    id: string,
    req: UpdateProjectRequest & { templateId: string },
  ): Promise<Project> {
    const prev = this.#project(id);
    const { templateId, ...rest } = req;
    const settings = { ...rest, projectId: prev.settings.projectId } as ProjectSettings;
    validateZones(settings.zones);
    this.state.update((s) => {
      const p = s.projects.find((x) => x.settings.projectId === id);
      if (p) {
        p.settings = settings;
        p.templateId = templateId;
        p.updatedAt = this.now();
      }
    });
    return this.toApiProject(id);
  }

  deleteProject(id: string): { deleted: true } {
    this.#project(id);
    this.state.update((s) => {
      s.projects = s.projects.filter((p) => p.settings.projectId !== id);
    });
    return { deleted: true };
  }

  // ------------------------------------------------------------------------------------------- templates

  templates(): Template[] {
    const at = '2026-11-01T00:00:00.000Z' as IsoUtc;
    const builtin = (Object.keys(BUILTIN_TEMPLATES) as ProjectSettings['template'][]).map(
      (kind): Template => {
        const t = BUILTIN_TEMPLATES[kind];
        return {
          id: `builtin-${kind}`,
          kind,
          name: TEMPLATE_WORD[kind],
          builtin: true,
          rootPattern: t.root.segment,
          tree: chainToTree(t.root.children),
          fileNamePattern: '{YYYYMMDD}_{HHMMSS}_{Camera}_{OriginalName}.{ext}',
          updatedAt: at,
        };
      },
    );
    return [...builtin, ...this.state.get().templates];
  }

  putTemplate(id: string, body: PutTemplateRequest): Template {
    if (id.startsWith('builtin-'))
      throw new DitError('INVALID_INPUT', 'Built-in templates cannot be overwritten', { id });
    const t: Template = { ...body, id, builtin: false, updatedAt: this.now() };
    templateFromApi(t); // validates
    this.state.update((s) => {
      s.templates = [...s.templates.filter((x) => x.id !== id), t];
    });
    return t;
  }

  #folderTemplate(templateId: string, kind: ProjectSettings['template']): FolderTemplate {
    const custom = this.state.get().templates.find((t) => t.id === templateId);
    if (custom === undefined) return BUILTIN_TEMPLATES[kind];
    try {
      return templateFromApi(custom);
    } catch {
      return BUILTIN_TEMPLATES[kind];
    }
  }

  // ------------------------------------------------------------------------------------------- plans

  planEntry(id: string): PlanEntry {
    const e = this.plans.get(id);
    if (e === undefined) throw new DitError('NOT_FOUND', 'Unknown plan', { planId: id });
    return e;
  }

  apiPlan(id: string): ApiPlan {
    const e = this.planEntry(id);
    return toApiPlan(e.plan, e.meta);
  }

  async destinationInfo(d: DestRuntime): Promise<DestinationInfo> {
    let freeBytes = d.volume.freeBytes;
    try {
      const s = await fs.promises.statfs(d.root);
      freeBytes = s.bavail * s.bsize;
    } catch {
      // keep listed value
    }
    return {
      destinationId: d.driveId,
      root: d.root,
      fsType: d.volume.fsType,
      freeBytes,
      readOnly: d.volume.readOnly,
      isNetwork: d.volume.isNetwork,
      physicalDiskKey: d.volume.physicalDiskKey,
      cloudSyncFolder: cloudSyncFolderOf(d.root),
      isSourceVolume: this.guard.sourceContaining(d.root) !== null,
      deviceKind: d.volume.kind,
    };
  }

  async buildPlan(req: {
    projectId: string;
    sources: string[];
    destinations: string[];
    overrides?:
      | {
          [K in 'zones' | 'cameraClocks' | 'dayCutoff' | 'renameFiles']?:
            ProjectSettings[K] | undefined;
        }
      | undefined;
  }): Promise<ApiPlan> {
    const stored = this.#project(req.projectId);
    const defined = Object.fromEntries(
      Object.entries(req.overrides ?? {}).filter(([, v]) => v !== undefined),
    );
    const project: ProjectSettings = { ...stored.settings, ...defined };
    const all = this.sourceRuntimes();
    const sources = req.sources.map((k) => {
      const s = all.find((x) => x.volumeKey === k);
      if (s === undefined)
        throw new DitError('NOT_FOUND', 'No attached source with this volume key', {
          volumeKey: k,
        });
      return s;
    });
    const connected = await this.destRuntimes();
    const dests = req.destinations.map((id) => {
      const d = connected.find((x) => x.driveId === id);
      if (d === undefined)
        throw new DitError('DESTINATION_GONE', 'Destination drive is not connected', {
          driveId: id,
        });
      return d;
    });
    for (const d of dests) await this.openRegistry(d);
    const plan = await plannerBuild(
      {
        project,
        template: this.#folderTemplate(stored.templateId, project.template),
        sources: sources.map((s) => {
          const card = s.entry?.card ?? null;
          return {
            sourceId: s.volumeKey,
            kind: s.kind,
            root: s.root,
            label: s.label,
            cardId: card?.cardId ?? null,
            generation: card?.generation ?? null,
            fingerprint: null,
          };
        }),
        destinations: await Promise.all(dests.map((d) => this.destinationInfo(d))),
        mode: this.config.copy.cascade,
        strict: this.config.copy.strict,
      },
      {
        metadata: this.metadata,
        registryFor: (id) => {
          const c = this.#registries.get(id);
          return c === undefined ? null : registryViewOf(c.reg);
        },
        guard: this.guard,
        clock: this.clock,
        cameraNames: await loadCameraNames(this.paths),
      },
    );
    const entry: PlanEntry = {
      plan,
      meta: {
        state: 'draft',
        expiredReason: null,
        sourceLabels: Object.fromEntries(sources.map((s) => [s.volumeKey, s.label])),
        driveNames: Object.fromEntries(dests.map((d) => [d.driveId, d.name])),
      },
      roots: Object.fromEntries(sources.map((s) => [s.volumeKey, s.root])),
    };
    this.plans.set(plan.planId, entry);
    this.savePlan(entry);
    this.#rememberThumbs(plan);
    return toApiPlan(plan, entry.meta);
  }

  #rememberThumbs(plan: PlannerPlan | FrozenPlan): void {
    for (const it of plan.items)
      if (it.thumbnailId !== null) this.#thumbs.set(it.thumbnailId, it.sourceAbsPath);
  }

  editPlan(id: string, body: PatchPlanRequest): ApiPlan {
    const e = this.planEntry(id);
    if (e.meta.state !== 'draft' || e.plan.approval !== null)
      throw new DitError('PLAN_NOT_APPROVABLE', 'Only a draft plan can be edited', {
        planId: id,
        state: e.meta.state,
      });
    const edits = body.edits.flatMap((x) => toDomainEdits(x));
    e.plan = applyEdits(e.plan as PlannerPlan, edits);
    this.savePlan(e);
    return toApiPlan(e.plan, e.meta);
  }

  /** G10: approval freezes the plan; the caller must quote the hash the user saw. */
  approvePlan(id: string, planHash: string): ApiPlan {
    const e = this.planEntry(id);
    if (e.meta.state === 'expired')
      throw new DitError('PLAN_EXPIRED', e.meta.expiredReason ?? 'Plan expired', { planId: id });
    if (e.meta.state !== 'draft')
      throw new DitError('PLAN_NOT_APPROVABLE', `Plan is ${e.meta.state}`, {
        planId: id,
        state: e.meta.state,
      });
    e.plan = freezePlan(e.plan, planHash, this.clock);
    e.meta.state = 'approved';
    this.savePlan(e);
    this.logger.info({ planId: id, planHash }, 'plan approved');
    return toApiPlan(e.plan, e.meta);
  }

  /** Plans survive restarts (G9); a failed write is logged, never fatal for the plan in memory. */
  savePlan(entry: PlanEntry): void {
    try {
      this.persist.savePlan(entry);
    } catch (e) {
      this.logger.error(
        { err: (e as Error).message, planId: entry.plan.planId },
        'plan not persisted',
      );
    }
  }

  saveJob(r: JobRecord): void {
    if (r.job.kind !== 'ingest') return;
    try {
      this.persist.saveJob(r.job);
    } catch (e) {
      this.logger.error({ err: (e as Error).message, jobId: r.job.jobId }, 'job not persisted');
    }
  }

  // ------------------------------------------------------------------------------------------- jobs

  holdSleep(on: boolean): void {
    if (on) {
      this.#sleepHolders += 1;
      if (this.#sleep === null) {
        try {
          this.#sleep = this.provider.preventSleep('DIT Ingest job running');
        } catch (e) {
          this.logger.warn({ err: (e as Error).message }, 'sleep prevention unavailable');
        }
      }
    } else {
      this.#sleepHolders = Math.max(0, this.#sleepHolders - 1);
      if (this.#sleepHolders === 0) {
        this.#sleep?.release();
        this.#sleep = null;
      }
    }
  }

  jobRecord(id: string): JobRecord {
    const r = this.jobs.get(id);
    if (r === undefined) throw new DitError('NOT_FOUND', 'Unknown job', { jobId: id });
    return r;
  }

  apiJob(id: string): Job {
    const r = this.jobRecord(id);
    return { ...r.job, progress: r.model.snapshot(true, this.clock.nowMs()) };
  }

  /** Pushes a delta snapshot at most `ui.progressHz` times per second per job (spec: ≤ 10/s). */
  scheduleProgress(r: JobRecord, immediate = false): void {
    const minGap = 1000 / Math.max(1, Math.min(10, this.config.ui.progressHz));
    const fire = (): void => {
      r.timer = null;
      r.lastEmit = this.clock.nowMs();
      this.emit({ type: 'job.progress', snapshot: r.model.snapshot(false, r.lastEmit) });
    };
    if (r.timer !== null) return;
    const wait = immediate ? 0 : Math.max(0, minGap - (this.clock.nowMs() - r.lastEmit));
    if (immediate && this.clock.nowMs() - r.lastEmit < minGap) {
      r.timer = setTimeout(fire, minGap - (this.clock.nowMs() - r.lastEmit));
      return;
    }
    r.timer = setTimeout(fire, wait);
  }

  setJobState(r: JobRecord, state: Job['state'], reason: string | null = null): void {
    const previous = r.job.state;
    if (previous === state) return;
    r.job.state = state;
    r.model.state = state;
    if (state === 'running' && r.job.startedAt === null) r.job.startedAt = this.now();
    if (['completed', 'failed', 'cancelled'].includes(state)) r.job.endedAt = this.now();
    this.saveJob(r);
    this.emit({ type: 'job.state', jobId: r.job.jobId, state, previous, reason });
    this.scheduleProgress(r, true);
  }

  async jobAction(id: string, action: 'pause' | 'resume' | 'cancel'): Promise<Job> {
    const r = this.jobRecord(id);
    if (r.control === null)
      throw new DitError('INVALID_INPUT', `This job cannot be ${action}d`, { jobId: id });
    if (action === 'pause') await r.control.pause();
    else if (action === 'cancel') await r.control.cancel();
    else await r.control.resume(); // resolves once running again; why it cannot resume reaches the caller
    return this.apiJob(id);
  }

  jobSummaries(): ApiJobSummary[] {
    return [...this.jobs.values()].map((r) => {
      const s = r.model.snapshot(false, this.clock.nowMs());
      return {
        jobId: r.job.jobId,
        kind: r.job.kind,
        state: r.job.state,
        title: r.job.title,
        createdAt: r.job.createdAt,
        bytesDone: s.totals.bytesDone,
        bytesTotal: s.totals.bytes,
        filesDone: s.totals.filesVerified,
        filesTotal: s.totals.files,
      };
    });
  }

  // ------------------------------------------------------------------------------------------- status

  /** Ingest jobs of this and earlier engine runs, as far as copies are concerned. */
  copyRuns(): CopyRun[] {
    const current = [...this.jobs.values()].flatMap((r) =>
      r.job.kind === 'ingest'
        ? [copyRunOf(r.job, this.plans.get(r.job.planId ?? '')?.plan, r.copies)]
        : [],
    );
    return [...this.pastRuns, ...current];
  }

  addSyncedCopies(copies: readonly SyncedCopy[]): void {
    for (const c of copies) this.#synced.set(c.hash, [...(this.#synced.get(c.hash) ?? []), c]);
  }

  #driveProbe(): DriveProbe {
    return {
      laterCopies: (hash, sizeBytes) =>
        (this.#synced.get(hash) ?? []).filter((c) => c.sizeBytes === sizeBytes),
      diskOf: (t) => {
        const live = this.#destCache.get(t.driveId);
        return live === undefined
          ? t.diskAtCopy
          : (live.volume.physicalDiskKey ?? `drive:${t.driveId}`);
      },
      stillThere: (t, sizeBytes) => {
        const root = this.#destCache.get(t.driveId)?.root;
        if (root === undefined) return false;
        const at = (rel: string): boolean => {
          const st = fs.statSync(nodePath.join(root, rel), { throwIfNoEntry: false });
          return st?.isFile() === true && st.size === sizeBytes;
        };
        if (at(t.relPath)) return true;
        // Renamed or moved by the engine since: the drive registry knows where the copy is now.
        const reg = this.#registries.get(t.driveId)?.reg;
        if (reg === undefined || t.hash === '') return false;
        return reg.files
          .findByHash(t.hash)
          .flatMap((f) => reg.files.getDestinations(f.fileId))
          .some(
            (d) =>
              d.driveId === t.driveId &&
              d.status === 'Verified' &&
              d.relPath !== null &&
              at(d.relPath),
          );
      },
    };
  }

  /** Opens the registries of connected drives holding copies of a card (needed to follow renames). */
  async openCopyDrives(cardId: string): Promise<void> {
    const probe = this.#driveProbe();
    const used = new Set(
      this.copyRuns().flatMap((r) =>
        [...r.copies.values()]
          .filter((c) => c.cardId === cardId)
          .flatMap((c) => allCopies(c, probe).map((t) => t.driveId)),
      ),
    );
    for (const d of await this.destRuntimes()) {
      if (!used.has(d.driveId)) continue;
      await this.openRegistry(d).catch((e: unknown) => {
        this.logger.warn({ err: (e as Error).message, driveId: d.driveId }, 'registry not opened');
      });
    }
  }

  /** G7 per card, from every recorded ingest job and the card as last read. */
  cardHealth(cardId: string): CardHealth {
    const read = this.#cardFiles.get(cardId);
    const generation =
      read?.generation ??
      this.devices.list().find((e) => e.card?.cardId === cardId)?.card?.generation ??
      this.catalog.cards.get(cardId as CardId)?.generation ??
      null;
    return cardHealthOf(
      { cardId, generation, files: read?.files ?? null },
      this.copyRuns(),
      this.config.safety.requiredCopies,
      this.#driveProbe(),
    );
  }

  singleCopy(): SingleCopySummary {
    const single = singleCopyOf(
      this.copyRuns(),
      this.config.safety.requiredCopies,
      this.#driveProbe(),
    );
    const known = this.catalog.cards;
    return {
      files: single.files,
      bytes: single.bytes,
      cards: [...single.cards].map(([cardId, files]) => ({
        cardId: cardId as CardId,
        shortLabel: known.get(cardId as CardId)?.shortLabel ?? null,
        files,
      })),
    };
  }

  async status(): Promise<StatusResponse> {
    const destinations = await this.destinations();
    const pendingSyncs: StatusResponse['pendingSyncs'] = [];
    for (const p of this.state.get().projects) {
      const replicas = this.catalog.projects.listReplicas(p.settings.projectId);
      if (replicas.length < 2) continue;
      const missing = replicas.filter(
        (r) => !destinations.some((d) => d.connected && d.driveId === r.driveId),
      );
      if (missing.length > 0 && missing.length < replicas.length)
        pendingSyncs.push({
          projectId: p.settings.projectId,
          projectName: p.settings.name,
          missingDrives: missing.map((m) => this.catalog.drives.get(m.driveId)?.name ?? m.driveId),
        });
    }
    return {
      engine: {
        version: this.version,
        startedAt: this.startedAt,
        now: this.now(),
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
      },
      sources: await this.sources(),
      destinations,
      jobs: this.jobSummaries(),
      singleCopy: this.singleCopy(),
      pendingSyncs,
    };
  }

  // ------------------------------------------------------------------------------------------- registry views

  registryCards(): CardsResponse {
    const attached = new Set(
      this.sourceRuntimes().flatMap((s) => (s.entry?.card ? [s.entry.card.cardId] : [])),
    );
    const probe = this.#driveProbe();
    const runs = this.copyRuns();
    return {
      cards: this.catalog.cards.list().map((c) => {
        let verifiedCopies = 0;
        for (const r of runs)
          for (const x of r.copies.values())
            if (x.cardId === c.cardId)
              verifiedCopies = Math.max(
                verifiedCopies,
                new Set(allCopies(x, probe).map((t) => probe.diskOf(t))).size,
              );
        return {
          cardId: c.cardId,
          shortLabel: c.shortLabel,
          label: c.fingerprint.label,
          serial: c.fingerprint.volumeSerial,
          capacityBytes: c.fingerprint.capacityBytes,
          generation: c.generation,
          health: this.cardHealth(c.cardId),
          files: c.fingerprint.fileCount,
          bytes: c.fingerprint.totalBytes,
          verifiedCopies,
          cameras: [],
          firstSeenAt: c.firstSeenAt,
          lastSeenAt: c.lastSeenAt,
          connected: attached.has(c.cardId),
        };
      }),
    };
  }

  async registryDrives(): Promise<DrivesResponse> {
    const connected = await this.destRuntimes();
    const drives: DrivesResponse['drives'] = [];
    for (const d of this.catalog.drives.list()) {
      const live = connected.find((c) => c.driveId === d.driveId);
      let files = 0;
      let bytes = 0;
      if (live !== undefined) {
        const copies = listVerifiedCopies(await this.openRegistry(live), live.driveId);
        files = copies.length;
        bytes = copies.reduce((n, c) => n + c.sizeBytes, 0);
      }
      drives.push({
        driveId: d.driveId,
        name: d.name,
        kind: live?.volume.kind ?? 'unknown',
        fsType: live?.volume.fsType ?? 'other',
        capacityBytes: live?.volume.capacityBytes ?? 0,
        freeBytes: live === undefined ? 0 : (await this.destinationInfo(live)).freeBytes,
        physicalDiskKey: d.physicalDiskKey,
        files,
        bytes,
        projects: this.catalog.projects.listReplicasByDrive(d.driveId).map((r) => r.relPath),
        lastVerifiedAt: null,
        healthCheckDue: false,
        lastSeenAt: live === undefined ? d.lastSeenAt : this.now(),
        connected: live !== undefined,
      });
    }
    return { drives };
  }

  // ------------------------------------------------------------------------------------------- thumbnails

  async thumbnail(id: string): Promise<Buffer> {
    const cacheDir = nodePath.join(this.paths.dataDir, 'thumbnails');
    const out = nodePath.join(cacheDir, `${id.replace(/[^A-Za-z0-9_-]/g, '_')}.jpg`);
    try {
      return await fs.promises.readFile(out);
    } catch {
      // not cached
    }
    const src = this.#thumbs.get(id);
    if (src === undefined) throw new DitError('NOT_FOUND', 'Unknown thumbnail', { id });
    this.guard.assertWritable(out);
    const tag = await this.metadata.extractPreview(src, out).catch(() => null);
    if (tag === null) throw new DitError('NOT_FOUND', 'No embedded preview', { id });
    return fs.promises.readFile(out);
  }

  writeAppJson(rel: string, value: unknown): void {
    writeJsonAtomic(nodePath.join(this.paths.dataDir, rel), value, this.guard);
  }
}

function chainToTree(children: FolderTemplate['root']['children'], depth = 0): Template['tree'] {
  return children.map((c, i) => ({
    id: `n${String(depth)}-${String(i)}`,
    pattern: c.segment.replace('{NN}', '{Day NN}'),
    role: c.segment.includes('{Category}')
      ? 'category'
      : c.segment.includes('{NN}')
        ? 'day'
        : 'static',
    children: chainToTree(c.children, depth + 1),
  }));
}

/** API template (tree with roles) → naming template (chain of segments). Validated by `parseTemplate`. */
export function templateFromApi(t: Template): FolderTemplate {
  interface Node {
    segment: string;
    children: Node[];
  }
  const toNode = (n: Template['tree'][number]): Node => ({
    segment: n.pattern.replace('{Day NN}', '{NN}'),
    children: n.children.slice(0, 1).map(toNode),
  });
  return parseTemplate({
    schema: 1,
    kind: t.kind,
    root: { segment: t.rootPattern, children: t.tree.slice(0, 1).map(toNode) },
  });
}
