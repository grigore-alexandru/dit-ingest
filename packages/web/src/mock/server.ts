import type {
  ApprovePlanRequest,
  ApproveSyncRequest,
  BuildPlanRequest,
  CardsResponse,
  CreateJobRequest,
  CreateProjectRequest,
  DestinationsResponse,
  DiffOutcome,
  DriveId,
  DrivesResponse,
  EjectRequest,
  EjectResponse,
  HistoryQuery,
  HistoryResponse,
  IsoUtc,
  Job,
  JobAction,
  JobId,
  Notification,
  PatchPlanRequest,
  ApiPlan,
  PlanId,
  Project,
  ProjectId,
  ProjectsResponse,
  PutTemplateRequest,
  ReportsResponse,
  ScanRequest,
  ScanResponse,
  ServerEvent,
  ApiSessionReport,
  SourcesResponse,
  StatusResponse,
  ApiSyncProposal,
  SyncRequest,
  Template,
  TemplatesResponse,
  UpdateProjectRequest,
  VerifyRequest,
} from '@dit/shared';
import {
  ApiRequestError,
  type ApiClient,
  type EventHandlers,
  type EventStream,
} from '../api/client.js';
import {
  DRIVE_LACIE,
  DRIVE_T7,
  mockDestinations,
  mockSources,
  type CatalogFile,
  type MockDestinationDef,
  type MockSourceDef,
} from './devices.js';
import {
  mockCards,
  mockDrives,
  mockProjects,
  mockReportDetail,
  mockReports,
  mockSyncProposal,
  mockTemplates,
  PROJECT_LISBON,
} from './fixtures.js';
import { JobSim } from './job.js';
import { applyEdits, buildMockPlan, emptyEdits, type PlanEditsState } from './plan.js';
import { mockUuid } from './rng.js';
import { thumbnailSvg } from './thumbs.js';

/** A server event without the envelope fields (distributive over the union). */
type EventBody = ServerEvent extends infer E
  ? E extends ServerEvent
    ? Omit<E, 'seq' | 'at'>
    : never
  : never;

interface PlanRecord {
  req: BuildPlanRequest;
  edits: PlanEditsState;
  plan: ApiPlan;
}

export interface MockOptions {
  /** Run the 10 Hz simulation timer (off in tests; drive with `tick`). */
  autoTick?: boolean;
  /** Artificial HTTP latency in ms. */
  latencyMs?: number;
  /** Seconds to pre-run the demo job so the live view opens mid-copy. */
  warmupSec?: number;
}

const TICK_MS = 100; // 10 Hz = the contract maximum

/** In-browser engine double implementing the HTTP + WS contract with a simulated running job. */
export class MockEngine implements ApiClient, EventStream {
  private readonly sources: MockSourceDef[] = mockSources();
  private readonly destinations: MockDestinationDef[] = mockDestinations();
  private readonly projects = new Map<string, Project>(
    mockProjects().map((p) => [p.settings.projectId, p]),
  );
  private readonly templates = new Map<string, Template>(mockTemplates().map((t) => [t.id, t]));
  private readonly plans = new Map<string, PlanRecord>();
  private readonly jobs = new Map<string, JobSim>();
  private readonly listeners = new Set<EventHandlers>();
  private reachable = true;
  private seq = 0;
  private clock = Date.parse('2026-11-09T09:14:00.000Z');
  private timer: ReturnType<typeof setInterval> | undefined;
  private counter = 0;
  private readonly latencyMs: number;
  private lastSingleCopy = -1;

  constructor(opts: MockOptions = {}) {
    this.latencyMs = opts.latencyMs ?? 120;
    this.startDemoJob(opts.warmupSec ?? 25);
    if (opts.autoTick ?? true) {
      this.timer = setInterval(() => {
        this.tick(TICK_MS / 1000);
      }, TICK_MS);
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private now = () => this.clock;
  private iso = () => new Date(this.clock).toISOString() as IsoUtc;

  // ------------------------------------------------------------------ simulation

  tick(dt: number): void {
    this.clock += dt * 1000;
    for (const job of this.jobs.values()) {
      const before = job.state;
      job.advance(dt);
      if (!this.reachable) continue;
      if (before === 'running' || job.state === 'running')
        this.emit({ type: 'job.progress', snapshot: job.snapshot(false) });
      if (before !== job.state) this.jobStateChanged(job, before);
    }
    const single = this.singleCopyFiles();
    if (single !== this.lastSingleCopy && this.reachable) {
      this.lastSingleCopy = single;
      this.emit({ type: 'single-copy', summary: this.singleCopySummary() });
    }
  }

  private jobStateChanged(job: JobSim, previous: Job['state']): void {
    this.emit({ type: 'job.state', jobId: job.jobId, state: job.state, previous, reason: null });
    if (job.state === 'completed') {
      this.notify(
        'success',
        'job-completed',
        'Offload complete',
        `${job.title}: every file verified on all destinations.`,
        job.jobId,
      );
      this.notify(
        'success',
        'safe-to-format',
        'Safe to format',
        `${job.plan.sources.map((s) => s.label).join(', ')} verified on 2 distinct drives.`,
        job.jobId,
      );
    }
  }

  private emit(event: EventBody): void {
    this.seq += 1;
    const full: ServerEvent = { ...event, seq: this.seq, at: this.iso() };
    for (const l of this.listeners) l.onEvent(full);
  }

  private notify(
    level: Notification['level'],
    kind: Notification['kind'],
    title: string,
    body: string,
    jobId: JobId | null,
  ): void {
    this.counter += 1;
    this.emit({
      type: 'notification',
      notification: { id: `n${String(this.counter)}`, level, kind, title, body, jobId },
    });
  }

  private singleCopyFiles(): number {
    let n = 37; // DJI exports that live only on the T7 (baseline)
    for (const j of this.jobs.values()) n += j.singleCopyFiles();
    return n;
  }

  private singleCopySummary(): StatusResponse['singleCopy'] {
    const files = this.singleCopyFiles();
    const card7 = this.sources[0]?.source.card;
    return {
      files,
      bytes: files * 180e6,
      cards: card7
        ? [{ cardId: card7.cardId, shortLabel: card7.shortLabel, files: Math.max(0, files - 37) }]
        : [],
    };
  }

  private startDemoJob(warmupSec: number): void {
    const sony = this.sources[0];
    if (!sony) return;
    const req: BuildPlanRequest = {
      projectId: PROJECT_LISBON,
      sources: [sony.source.volume.volumeKey],
      destinations: [DRIVE_T7, DRIVE_LACIE],
    };
    const rec = this.makePlan(req, 'demo');
    // Accept the Day 00 suggestion for the airport files, then approve.
    const inboxGroups = rec.plan.inbox.map(
      (e) => rec.plan.items.find((i) => i.itemId === e.itemId)?.groupId ?? e.itemId,
    );
    applyEdits(
      rec.edits,
      [
        {
          op: 'assign-inbox',
          refs: { groupIds: inboxGroups, itemIds: [] },
          target: { kind: 'day', day: '2026-11-03' },
        },
      ],
      rec.plan.items,
    );
    rec.plan = this.rebuild(rec.req, rec.edits, rec.plan.planId);
    rec.plan = { ...rec.plan, state: 'executing', approvedAt: this.iso() };
    const job = new JobSim(
      mockUuid('job-demo') as JobId,
      'CARD-07 → T7 Shield + LaCie',
      rec.plan,
      this.sources,
      this.destinations,
      this.now,
    );
    this.jobs.set(job.jobId, job);
    for (let t = 0; t < warmupSec; t += 0.5) job.advance(0.5);
    this.clock += warmupSec * 1000;
  }

  // ------------------------------------------------------------------ dev controls

  /** Simulates the engine process going away (WS drops, HTTP fails). The simulation keeps running. */
  simulateDisconnect(): void {
    this.reachable = false;
    for (const l of this.listeners) l.onState('closed');
  }

  simulateReconnect(): void {
    for (const l of this.listeners) l.onState('connecting');
    setTimeout(() => {
      this.reachable = true;
      for (const l of this.listeners) this.greet(l);
    }, 700);
  }

  get isReachable(): boolean {
    return this.reachable;
  }

  private greet(l: EventHandlers): void {
    l.onState('open');
    this.seq += 1;
    l.onEvent({
      type: 'hello',
      serverVersion: '0.1.0-mock',
      protocol: 1,
      seq: this.seq,
      at: this.iso(),
    });
    for (const job of this.jobs.values()) {
      if (!job.isActive) continue;
      this.seq += 1;
      l.onEvent({
        type: 'job.progress',
        snapshot: job.snapshot(true),
        seq: this.seq,
        at: this.iso(),
      });
    }
  }

  connect(handlers: EventHandlers): () => void {
    this.listeners.add(handlers);
    handlers.onState('connecting');
    const t = setTimeout(() => {
      if (this.reachable) this.greet(handlers);
      else handlers.onState('closed');
    }, 50);
    return () => {
      clearTimeout(t);
      this.listeners.delete(handlers);
    };
  }

  // ------------------------------------------------------------------ helpers

  private async respond<T>(fn: () => T): Promise<T> {
    if (this.latencyMs > 0) await new Promise((r) => setTimeout(r, this.latencyMs));
    if (!this.reachable)
      throw new ApiRequestError(0, 'ENGINE_UNREACHABLE', 'Engine is not reachable');
    return fn();
  }

  private notFound(what: string): never {
    throw new ApiRequestError(404, 'NOT_FOUND', `${what} not found`);
  }

  private existing = (f: CatalogFile, driveId: DriveId): DiffOutcome => {
    if (!f.key.startsWith('sony:') || f.cameraClockMs === null) return 'new';
    const day = new Date(f.cameraClockMs - 2 * 3600_000).toISOString().slice(0, 10);
    if (day <= '2026-11-05' && day >= '2026-11-04') return 'existing';
    if (driveId === DRIVE_LACIE && f.name === 'DSC01904.JPG') return 'conflict';
    return 'new';
  };

  private makePlan(req: BuildPlanRequest, idSeed: string): PlanRecord {
    const planId = mockUuid(`plan-${idSeed}`) as PlanId;
    const edits = emptyEdits();
    const rec: PlanRecord = { req, edits, plan: this.rebuild(req, edits, planId) };
    this.plans.set(planId, rec);
    return rec;
  }

  private rebuild(req: BuildPlanRequest, edits: PlanEditsState, planId: PlanId): ApiPlan {
    const project = this.projects.get(req.projectId) ?? this.notFound('Project');
    const o = req.overrides ?? {};
    const settings = {
      ...project.settings,
      ...(o.zones
        ? {
            zones: o.zones.map((z) => ({
              zone: z.zone,
              fromUtc: (z.fromUtc ?? null) as IsoUtc | null,
            })),
          }
        : {}),
      ...(o.cameraClocks ? { cameraClocks: o.cameraClocks } : {}),
      ...(o.dayCutoff !== undefined ? { dayCutoff: o.dayCutoff } : {}),
      ...(o.renameFiles !== undefined ? { renameFiles: o.renameFiles } : {}),
    };
    return buildMockPlan({
      planId,
      createdAt: this.iso(),
      project: settings,
      sources: this.sources.filter((s) => req.sources.includes(s.source.volume.volumeKey)),
      destinations: this.destinations.filter(
        (d) => d.destination.driveId !== null && req.destinations.includes(d.destination.driveId),
      ),
      edits,
      existing: this.existing,
      duplicateKeys: new Set(['dji:DJI_0003.MP4']),
    });
  }

  /** Verify / sync jobs are accepted but not simulated by the mock (state stays `pending`). */
  private stubJob(kind: 'verify' | 'sync', title: string): Job {
    const jobId = mockUuid(`${kind}-${String(this.counter++)}`) as JobId;
    const at = this.iso();
    return {
      jobId,
      kind,
      state: 'pending',
      title,
      planId: null,
      projectId: null,
      sessionId: null,
      createdAt: at,
      startedAt: null,
      endedAt: null,
      error: null,
      progress: {
        jobId,
        seq: 0,
        at,
        state: 'pending',
        totals: { files: 0, filesVerified: 0, filesFailed: 0, bytes: 0, bytesDone: 0 },
        bytesPerSec: 0,
        sources: [],
        destinations: [],
        full: true,
        files: [],
      },
    };
  }

  private jobOr404(id: string): JobSim {
    return this.jobs.get(id) ?? this.notFound('Job');
  }

  // ------------------------------------------------------------------ ApiClient

  getStatus = () =>
    this.respond<StatusResponse>(() => ({
      engine: {
        version: '0.1.0-mock',
        startedAt: '2026-11-09T07:00:00.000Z' as IsoUtc,
        now: this.iso(),
        platform: 'darwin',
      },
      sources: this.sources.map((s) => s.source),
      destinations: this.destinations.map((d) => d.destination),
      jobs: [...this.jobs.values()].map((j) => {
        const p = j.snapshot(true, false);
        return {
          jobId: j.jobId,
          kind: 'ingest' as const,
          state: j.state,
          title: j.title,
          createdAt: j.createdAt,
          bytesDone: p.totals.bytesDone,
          bytesTotal: p.totals.bytes,
          filesDone: p.totals.filesVerified,
          filesTotal: p.totals.files,
        };
      }),
      singleCopy: this.singleCopySummary(),
      pendingSyncs: [
        {
          projectId: mockProjects()[1]?.settings.projectId ?? ('' as ProjectId),
          projectName: 'Event - Ana & Mihai Wedding - October 2026',
          missingDrives: ['Studio RAID 16TB'],
        },
      ],
    }));
  getSources = () =>
    this.respond<SourcesResponse>(() => ({ sources: this.sources.map((s) => s.source) }));
  getDestinations = () =>
    this.respond<DestinationsResponse>(() => ({
      destinations: this.destinations.map((d) => d.destination),
    }));
  addDestination = () =>
    this.respond<never>(() => {
      throw new ApiRequestError(
        400,
        'INVALID_INPUT',
        'Adding destination folders is not available in the demo engine',
      );
    });
  listProjects = () =>
    this.respond<ProjectsResponse>(() => ({ projects: [...this.projects.values()] }));
  getProject = (id: string) =>
    this.respond(() => this.projects.get(id) ?? this.notFound('Project'));
  createProject = (body: CreateProjectRequest) =>
    this.respond<Project>(() => {
      const projectId = mockUuid(`project-${body.name}-${String(this.projects.size)}`) as ProjectId;
      const kind =
        body.template === 'trip' ? 'Trip' : body.template === 'event' ? 'Event' : 'Project';
      const p: Project = {
        settings: {
          projectId,
          template: body.template,
          name: body.name,
          monthLabel: body.monthLabel ?? null,
          startDate: body.startDate,
          endDate: body.endDate ?? null,
          zones: body.zones.map((z) => ({
            zone: z.zone,
            fromUtc: (z.fromUtc ?? null) as IsoUtc | null,
          })),
          cameraClocks: body.cameraClocks ?? [],
          dayCutoff: body.dayCutoff ?? '04:00',
          renameFiles: body.renameFiles ?? true,
          dayNightSplit: body.dayNightSplit ?? { enabled: false, eveningOffsetMinutes: 60 },
          requiredCopies: body.requiredCopies ?? 2,
        },
        folderName: `${kind} - ${body.name} - ${body.monthLabel ?? 'November 2026'}`,
        templateId: body.templateId,
        createdAt: this.iso(),
        updatedAt: this.iso(),
        drives: [],
        files: 0,
        bytes: 0,
      };
      this.projects.set(projectId, p);
      return p;
    });
  updateProject = (id: string, body: UpdateProjectRequest) =>
    this.respond<Project>(() => {
      const p = this.projects.get(id) ?? this.notFound('Project');
      const { templateId, ...settings } = body;
      const next: Project = {
        ...p,
        templateId,
        updatedAt: this.iso(),
        settings: {
          ...p.settings,
          ...settings,
          zones: settings.zones.map((z) => ({
            zone: z.zone,
            fromUtc: (z.fromUtc ?? null) as IsoUtc | null,
          })),
        },
      };
      this.projects.set(id, next);
      return next;
    });
  deleteProject = (id: string) =>
    this.respond(() => {
      this.projects.delete(id);
      return { deleted: true as const };
    });
  scan = (body: ScanRequest) =>
    this.respond<ScanResponse>(() => ({
      sources: this.sources
        .filter((s) => !body.sources?.length || body.sources.includes(s.source.volume.volumeKey))
        .map((s) => s.source),
    }));
  buildPlan = (body: BuildPlanRequest) =>
    this.respond(
      () => this.makePlan(body, `${String(Date.now())}-${String(this.plans.size)}`).plan,
    );
  getPlan = (id: string) =>
    this.respond(() => (this.plans.get(id) ?? this.notFound('ApiPlan')).plan);
  editPlan = (id: string, body: PatchPlanRequest) =>
    this.respond(() => {
      const rec = this.plans.get(id) ?? this.notFound('ApiPlan');
      if (rec.plan.state !== 'draft')
        throw new ApiRequestError(409, 'PLAN_NOT_APPROVABLE', 'Only draft plans can be edited');
      applyEdits(rec.edits, body.edits, rec.plan.items);
      rec.plan = this.rebuild(rec.req, rec.edits, rec.plan.planId);
      return rec.plan;
    });
  approvePlan = (id: string, body: ApprovePlanRequest) =>
    this.respond(() => {
      const rec = this.plans.get(id) ?? this.notFound('ApiPlan');
      if (rec.plan.planHash !== body.planHash)
        throw new ApiRequestError(
          409,
          'PLAN_HASH_MISMATCH',
          'The plan changed since you viewed it',
        );
      if (!rec.plan.approvable)
        throw new ApiRequestError(409, 'PLAN_NOT_APPROVABLE', rec.plan.blockers.join('; '));
      rec.plan = { ...rec.plan, state: 'approved', approvedAt: this.iso() };
      return rec.plan;
    });
  createJob = (body: CreateJobRequest) =>
    this.respond<Job>(() => {
      const rec = this.plans.get(body.planId) ?? this.notFound('ApiPlan');
      if (rec.plan.state !== 'approved')
        throw new ApiRequestError(409, 'PLAN_NOT_APPROVABLE', 'ApiPlan is not approved');
      rec.plan = { ...rec.plan, state: 'executing' };
      const title = `${rec.plan.sources.map((s) => s.label).join(' + ')} → ${rec.plan.destinations.map((d) => d.name.split(' ')[0] ?? d.name).join(' + ')}`;
      const job = new JobSim(
        mockUuid(`job-${rec.plan.planId}`) as JobId,
        title,
        rec.plan,
        this.sources,
        this.destinations,
        this.now,
      );
      this.jobs.set(job.jobId, job);
      this.emit({
        type: 'job.state',
        jobId: job.jobId,
        state: 'running',
        previous: null,
        reason: null,
      });
      this.emit({ type: 'job.progress', snapshot: job.snapshot(true) });
      return job.toJob();
    });
  getJob = (id: string) => this.respond(() => this.jobOr404(id).toJob());
  jobAction = (id: string, action: JobAction) =>
    this.respond(() => {
      const job = this.jobOr404(id);
      const before = job.state;
      job[action]();
      if (before !== job.state) this.jobStateChanged(job, before);
      this.emit({ type: 'job.progress', snapshot: job.snapshot(false) });
      return job.toJob();
    });
  verify = (body: VerifyRequest) =>
    this.respond<Job>(() =>
      this.stubJob('verify', `Verify ${body.target.kind} (${body.mode ?? 'standard'})`),
    );
  proposeSync = (body: SyncRequest) =>
    this.respond<ApiSyncProposal>(() => mockSyncProposal(body.projectId));
  approveSync = (proposalId: string, body: ApproveSyncRequest) =>
    this.respond<Job>(() => {
      const p = mockSyncProposal(PROJECT_LISBON);
      if (proposalId === p.proposalId && body.proposalHash !== p.proposalHash) {
        throw new ApiRequestError(
          409,
          'PLAN_HASH_MISMATCH',
          'The sync proposal changed since you viewed it',
        );
      }
      return this.stubJob('sync', `Sync ${String(body.actionIds.length)} action(s)`);
    });
  listReports = (projectId?: string) =>
    this.respond<ReportsResponse>(() => ({
      reports: mockReports().filter((r) => !projectId || r.projectId === projectId),
    }));
  getReport = (sessionId: string) =>
    this.respond<ApiSessionReport>(() => {
      const r = mockReports().find((x) => x.sessionId === sessionId) ?? this.notFound('Report');
      return mockReportDetail(r);
    });
  getHistory = (query: HistoryQuery) =>
    this.respond<HistoryResponse>(() => {
      const q = (query.q ?? '').trim().toLowerCase();
      const sessions = mockReports().filter(
        (r) =>
          !q || [r.projectName, ...r.cards, ...r.drives].some((s) => s.toLowerCase().includes(q)),
      );
      return { sessions, nextCursor: null };
    });
  getRegistryCards = () => this.respond<CardsResponse>(() => ({ cards: mockCards() }));
  getRegistryDrives = () => this.respond<DrivesResponse>(() => ({ drives: mockDrives() }));
  eject = (body: EjectRequest) =>
    this.respond<EjectResponse>(() => {
      const busy = [...this.jobs.values()].some(
        (j) => j.isActive && j.plan.sources.some((s) => s.volumeKey === body.volumeKey),
      );
      if (busy)
        throw new ApiRequestError(409, 'NOT_SAFE_TO_EJECT', 'A running job is reading this card');
      const src =
        this.sources.find((s) => s.source.volume.volumeKey === body.volumeKey) ??
        this.notFound('Volume');
      if (src.source.card?.health !== 'safe-to-format' && !body.allowUnverified) {
        throw new ApiRequestError(
          409,
          'NOT_SAFE_TO_EJECT',
          'Not every file of this card is verified on 2 drives',
        );
      }
      return { ejected: true, volumeKey: body.volumeKey, reason: null };
    });
  listTemplates = () =>
    this.respond<TemplatesResponse>(() => ({ templates: [...this.templates.values()] }));
  putTemplate = (id: string, body: PutTemplateRequest) =>
    this.respond<Template>(() => {
      if (this.templates.get(id)?.builtin)
        throw new ApiRequestError(409, 'INVALID_INPUT', 'Built-in templates cannot be overwritten');
      const t: Template = { ...body, id, builtin: false, updatedAt: this.iso() };
      this.templates.set(id, t);
      return t;
    });
  thumbnail = (id: string) =>
    this.respond(() => new Blob([thumbnailSvg(id)], { type: 'image/svg+xml' }));
}
