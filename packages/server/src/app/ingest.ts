import fs from 'node:fs';
import nodePath from 'node:path';
import type {
  DriveId,
  FrozenPlan,
  Job,
  JobId,
  PlanItem,
  ReportDecisionEvent,
  ReportFileOutcome,
  ReportInput,
} from '@dit/shared';
import {
  committedRecords,
  CopyJob,
  createRealIo,
  type CopyPlanInput,
  type JobSummary,
} from '../engine/index.js';
import { DitError } from '../errors/index.js';
import {
  collectSourceFacts,
  registerFoundCopies,
  revalidate,
  toCopyPlanInput,
} from '../planner/index.js';
import type { App, DestRuntime, JobRecord, PlanEntry } from './app.js';
import { ProgressModel } from './progress.js';
import { saveAndWriteReport, type ReportContext } from './reports.js';
import { RegistrySink } from './sink.js';

export const TERMINAL = new Set<string>(['completed', 'failed', 'cancelled']);

/** `_DIT/project.json` in the project folder of a destination (project identity travels with the drive). */
async function ensureProjectFolder(
  app: App,
  d: DestRuntime,
  folder: string,
  plan: FrozenPlan,
): Promise<void> {
  const projectRoot = nodePath.join(d.root, folder);
  const file = nodePath.join(projectRoot, '_DIT', 'project.json');
  if (fs.existsSync(file)) return;
  app.guard.assertWritable(file);
  await fs.promises.mkdir(nodePath.dirname(file), { recursive: true });
  const body = {
    schema: 1,
    projectId: plan.project.projectId,
    name: plan.project.name,
    template: plan.project.template,
    createdAt: app.now(),
  };
  await fs.promises.writeFile(file, `${JSON.stringify(body, null, 2)}\n`, { flag: 'wx' });
}

/** POST /api/jobs: re-validates the frozen plan (G10), then runs the copy engine in the background. */
export async function startIngest(app: App, planId: string): Promise<Job> {
  const entry = app.planEntry(planId);
  if (entry.meta.state === 'expired')
    throw new DitError('PLAN_EXPIRED', entry.meta.expiredReason ?? 'Plan expired', { planId });
  if (entry.meta.state !== 'approved' || entry.plan.approval === null)
    throw new DitError('PLAN_NOT_APPROVABLE', `Plan is ${entry.meta.state}; approve it first`, {
      planId,
    });
  const plan = entry.plan as FrozenPlan;

  const connected = await app.destRuntimes();
  const dests: DestRuntime[] = [];
  for (const d of plan.destinations) {
    const live = connected.find((c) => c.driveId === d.destinationId);
    if (live !== undefined) dests.push(live);
  }
  const facts = [];
  for (const s of plan.sources) {
    const root = entry.roots[s.sourceId] ?? s.root;
    if (fs.existsSync(root)) facts.push(await collectSourceFacts(s.sourceId, root));
  }
  const check = revalidate(plan, {
    sources: facts,
    destinations: await Promise.all(dests.map((d) => app.destinationInfo(d))),
  });
  if (check.status === 'expired') {
    const reason = check.reasons.map((r) => r.message).join('; ');
    expirePlan(app, entry, reason);
    throw new DitError('PLAN_EXPIRED', `Plan expired: ${reason}`, {
      planId,
      reasons: check.reasons,
    });
  }

  for (const d of dests) await app.openRegistry(d);
  for (const [i, pd] of plan.destinations.entries()) {
    const d = dests.find((x) => x.driveId === pd.destinationId);
    if (d === undefined) continue;
    await ensureProjectFolder(app, d, pd.projectFolder, plan);
    app.catalog.projects.saveReplica({
      projectId: plan.project.projectId,
      driveId: d.driveId,
      relPath: pd.projectFolder,
      role: i === 0 ? 'master' : 'backup',
      status: 'in-sync',
      lastSyncAt: null,
    });
  }
  registerFoundCopies(plan, (id) => app.registry(id));

  const sessionId = plan.sessionId;
  const startedAt = app.now();
  const firstCard = plan.sources.find((s) => s.cardId !== null);
  const session = {
    sessionId,
    kind: 'ingest' as const,
    state: 'running' as const,
    startedAt,
    endedAt: null,
    projectId: plan.project.projectId,
    cardId: firstCard?.cardId ?? null,
    cardGeneration: firstCard?.generation ?? null,
    note: null,
  };
  for (const d of dests) app.registry(d.driveId).sessions.start(session);
  app.catalog.sessions.start(session);

  const jobId = crypto.randomUUID() as JobId;
  const record = newIngestRecord(app, entry, {
    jobId,
    kind: 'ingest',
    state: 'pending',
    title: `Ingest → ${app.projectFolderName(plan.project)}`,
    planId: plan.planId,
    projectId: plan.project.projectId,
    sessionId,
    createdAt: startedAt,
    startedAt: null,
    endedAt: null,
    error: null,
  });
  app.jobs.set(jobId, record);
  entry.meta.state = 'executing';
  app.savePlan(entry);
  app.saveJob(record);
  launchIngest(app, entry, record, dests, null);
  return app.apiJob(jobId);
}

export function expirePlan(app: App, entry: PlanEntry, reason: string): void {
  entry.meta.state = 'expired';
  entry.meta.expiredReason = reason;
  app.savePlan(entry);
  app.emit({ type: 'plan.expired', planId: entry.plan.planId, reason });
}

function projectRelOf(plan: FrozenPlan): (destId: string, rel: string) => string {
  const folderOf = new Map(plan.destinations.map((d) => [d.destinationId, d.projectFolder]));
  return (destId, rel) => {
    const pf = folderOf.get(destId) ?? '';
    return rel.startsWith(`${pf}/`) ? rel.slice(pf.length + 1) : rel;
  };
}

/** Progress model of an ingest job over its frozen plan. */
function ingestModel(
  app: App,
  entry: PlanEntry,
  jobId: JobId,
  input: CopyPlanInput,
): ProgressModel {
  const plan = entry.plan as FrozenPlan;
  const projectRel = projectRelOf(plan);
  return new ProgressModel(
    jobId,
    input.items.map((it) => ({
      itemId: it.itemId,
      sourceVolumeKey: plan.items.find((p) => p.itemId === it.itemId)?.sourceId ?? '',
      sizeBytes: it.sizeBytes,
      targets: it.targets.map((t) => ({
        driveId: t.destinationId,
        targetPath: projectRel(t.destinationId, t.relPath),
      })),
    })),
    plan.destinations.map((d) => ({
      driveId: d.destinationId,
      name: entry.meta.driveNames[d.destinationId] ?? d.destinationId,
    })),
    plan.sources.map((s) => ({
      volumeKey: s.sourceId,
      label: entry.meta.sourceLabels[s.sourceId] ?? s.label ?? s.sourceId,
    })),
  );
}

/** A job record without a running engine (new, or restored after a restart); `launchIngest` attaches one. */
export function newIngestRecord(app: App, entry: PlanEntry, job: JobRecord['job']): JobRecord {
  const plan = entry.plan as FrozenPlan;
  const input = toCopyPlanInput(plan);
  const model = ingestModel(app, entry, job.jobId, input);
  model.state = job.state;
  const projectRel = projectRelOf(plan);
  for (const r of committedRecords(app.paths.journalsDir, plan.sessionId))
    model.set(r.itemId, r.destinationId, 'Verified', projectRel(r.destinationId, r.relPath));
  return {
    job,
    model,
    sourceVolumeKeys: plan.sources.map((s) => s.sourceId),
    control: null,
    copies: new Map(),
    timer: null,
    lastEmit: 0,
  };
}

/** Engine input with source paths moved to where each source is mounted now (a card can remount elsewhere). */
function rebased(
  entry: PlanEntry,
  input: CopyPlanInput,
  roots: Map<string, string> | null,
): CopyPlanInput {
  if (roots === null) return input;
  const plan = entry.plan as FrozenPlan;
  const sourceOf = new Map(plan.items.map((it) => [it.itemId, it.sourceId]));
  return {
    ...input,
    items: input.items.map((it) => {
      const sid = sourceOf.get(it.itemId) ?? '';
      const was = entry.roots[sid] ?? plan.sources.find((s) => s.sourceId === sid)?.root;
      const now = roots.get(sid);
      if (
        was === undefined ||
        now === undefined ||
        was === now ||
        !it.sourceAbsPath.startsWith(was)
      )
        return it;
      return { ...it, sourceAbsPath: now + it.sourceAbsPath.slice(was.length) };
    }),
  };
}

/**
 * Runs the copy engine for a job record. `roots` (sourceId → current mount path) is given when an interrupted
 * job resumes after a restart: copies already committed in the session journal are skipped, the rest restart.
 */
export function launchIngest(
  app: App,
  entry: PlanEntry,
  record: JobRecord,
  dests: DestRuntime[],
  roots: Map<string, string> | null,
): void {
  const plan = entry.plan as FrozenPlan;
  const approval = plan.approval;
  const resumed = roots !== null;
  const jobId = record.job.jobId;
  const sessionId = plan.sessionId;
  const startedAt = record.job.createdAt;
  const input = rebased(entry, toCopyPlanInput(plan), roots);
  const sink = new RegistrySink(
    plan,
    (id) => app.registry(id),
    app.catalog,
    resumed ? committedRecords(app.paths.journalsDir, sessionId) : [],
  );
  const projectRel = projectRelOf(plan);
  const model = ingestModel(app, entry, jobId, input);
  model.state = record.job.state;
  record.model = model;
  const job = new CopyJob(
    input,
    {
      io: createRealIo(),
      guard: app.guard,
      sink,
      journalDir: app.paths.journalsDir,
      copy: app.config.copy,
      progressHz: app.config.ui.progressHz,
      clock: app.clock,
      logger: app.logger.child({ jobId }),
      preventSleep: (on) => {
        app.holdSleep(on);
      },
      mhlCreator: app.mhlCreator,
    },
    { jobId },
  );
  const events: ReportDecisionEvent[] = [
    {
      kind: 'decision',
      subject: 'Plan',
      decision: `Approved plan ${plan.planHash.slice(0, 12)}…`,
      reason: 'Explicit user approval of the frozen plan',
      atUtc: approval.approvedAtUtc,
    },
  ];
  if (resumed)
    events.push({
      kind: 'decision',
      subject: 'Job',
      decision: 'Resumed after an interruption',
      reason:
        'Copies verified before the interruption were kept; unfinished files restarted from zero',
      atUtc: app.now(),
    });
  const disks = new Map<string, string>(
    dests.map((d) => [d.driveId, d.volume.physicalDiskKey ?? `drive:${d.driveId}`]),
  );
  const syncStatuses = (): void => {
    for (const s of job.statuses()) {
      model.set(
        s.itemId,
        s.destinationId,
        s.status,
        s.finalRelPath === undefined ? undefined : projectRel(s.destinationId, s.finalRelPath),
      );
    }
    for (const r of sink.records) {
      const it = plan.items.find((p) => p.itemId === r.itemId);
      const src = plan.sources.find((s) => s.sourceId === it?.sourceId);
      const c = record.copies.get(r.itemId) ?? {
        cardId: src?.cardId ?? null,
        bytes: r.sizeBytes,
        disks: new Set<string>(),
      };
      c.disks.add(disks.get(r.destinationId) ?? r.destinationId);
      record.copies.set(r.itemId, c);
    }
  };
  // Already-present items count as verified copies for the single-copy banner.
  for (const it of plan.items) {
    if (it.action !== 'already-present') continue;
    const src = plan.sources.find((s) => s.sourceId === it.sourceId);
    record.copies.set(it.itemId, {
      cardId: src?.cardId ?? null,
      bytes: it.sizeBytes,
      disks: new Set(it.targets.map((t) => disks.get(t.destinationId) ?? t.destinationId)),
    });
  }
  job.on((e) => {
    if (e.type === 'state') {
      syncStatuses();
      // Terminal states are published by `finish`, after the registry, MHL and report are written.
      if (!TERMINAL.has(e.state)) app.setJobState(record, e.state, e.message ?? e.reason ?? null);
    } else if (e.type === 'progress') {
      syncStatuses();
      app.scheduleProgress(record);
    } else if (e.type === 'alert') {
      events.push({
        kind: 'problem',
        subject: e.itemId ?? e.destinationId ?? 'job',
        decision: e.code,
        reason: e.message,
        atUtc: app.now(),
      });
      app.emit({
        type: 'notification',
        notification: {
          id: crypto.randomUUID(),
          level: e.severity === 'error' ? 'error' : 'warning',
          kind: e.code === 'DESTINATION_SUSPENDED' ? 'destination-suspended' : 'file-failed',
          title: e.code,
          body: e.message,
          jobId,
        },
      });
    }
  });

  const finish = async (summary: JobSummary): Promise<void> => {
    syncStatuses();
    if (!TERMINAL.has(summary.state)) {
      app.setJobState(record, summary.state); // paused / interrupted
      return;
    }
    entry.meta.state = 'executed';
    app.savePlan(entry);
    const endedAt = app.now();
    for (const d of dests) {
      try {
        app.registry(d.driveId).sessions.setState(sessionId, summary.state);
      } catch {
        // drive gone
      }
    }
    try {
      app.catalog.sessions.setState(sessionId, summary.state);
    } catch {
      // ignore
    }
    await writeIngestReport(app, {
      plan,
      dests,
      summary,
      startedAt,
      endedAt,
      events,
      statusOf: (i, d) => model.statusOf(i, d),
    });
    record.job.error =
      summary.state === 'failed'
        ? `${String(summary.failed)} failed, ${String(summary.unreadable)} unreadable`
        : null;
    const ok = summary.state === 'completed';
    const title = ok
      ? 'Ingest complete'
      : summary.state === 'cancelled'
        ? 'Ingest cancelled'
        : 'Ingest finished with errors';
    const body = `${String(summary.verified + summary.skipped)} copies verified · ${app.projectFolderName(plan.project)}`;
    await app.notifier.notify({ title, body, kind: ok ? 'finished' : 'error' });
    app.emit({
      type: 'notification',
      notification: {
        id: crypto.randomUUID(),
        level: ok ? 'success' : 'error',
        kind: ok ? 'job-completed' : 'job-failed',
        title,
        body,
        jobId,
      },
    });
    const single = app.singleCopy();
    if (single.files > 0) app.emit({ type: 'single-copy', summary: single });
    app.setJobState(record, summary.state, record.job.error);
  };
  const run = (p: Promise<JobSummary>): Promise<void> =>
    p.then(finish, (e: unknown) => {
      record.job.error = (e as Error).message;
      app.setJobState(record, 'failed', (e as Error).message);
      app.logger.error({ err: (e as Error).message, jobId }, 'ingest job crashed');
    });
  const liveRoots = new Map(
    plan.sources.map((s) => [
      s.sourceId,
      roots?.get(s.sourceId) ?? entry.roots[s.sourceId] ?? s.root,
    ]),
  );
  record.control = {
    pause: () => job.pause(),
    // Resolves once the job runs again; validation errors (card missing, card changed) reach the caller.
    resume: async () => {
      const at = await resumableAt(app, entry);
      for (const [sid, root] of at.roots)
        if (liveRoots.get(sid) !== root)
          throw new DitError(
            'SOURCE_GONE',
            'The card is mounted at another path; restart the engine to resume',
            {
              sourceId: sid,
              root,
            },
          );
      void run(job.resume());
    },
    cancel: () => job.cancel(),
  };
  if (resumed) app.setJobState(record, 'pending', 'Resuming');
  void run(job.start());
}

/**
 * Where an approved plan's sources and destinations are now, for a resume: cards are matched by recognized
 * identity (same card id), folder sources by path; every destination must be connected and every source's
 * listing must still equal the frozen plan's (G10), otherwise the plan expires.
 */
export async function resumableAt(
  app: App,
  entry: PlanEntry,
): Promise<{ roots: Map<string, string>; dests: DestRuntime[] }> {
  const plan = entry.plan as FrozenPlan;
  const roots = new Map<string, string>();
  for (const s of plan.sources) {
    const label = entry.meta.sourceLabels[s.sourceId] ?? s.label ?? s.sourceId;
    let root: string | undefined;
    if (s.cardId !== null) {
      for (const c of app.sourceRuntimes())
        if (c.kind === 'card' && c.entry !== null && c.entry.card === null)
          await app.devices.identifyCard(c.volumeKey).catch(() => undefined);
      root = app
        .sourceRuntimes()
        .find((c) => c.kind === 'card' && c.entry?.card?.cardId === s.cardId)?.root;
    } else {
      const was = entry.roots[s.sourceId] ?? s.root;
      if (fs.existsSync(was)) root = was;
    }
    if (root === undefined)
      throw new DitError('SOURCE_GONE', `Connect ${label} to resume`, {
        sourceId: s.sourceId,
        cardId: s.cardId,
      });
    roots.set(s.sourceId, root);
  }
  const connected = await app.destRuntimes();
  const dests: DestRuntime[] = [];
  for (const d of plan.destinations) {
    const live = connected.find((c) => c.driveId === d.destinationId);
    if (live === undefined)
      throw new DitError(
        'DESTINATION_GONE',
        `Connect ${entry.meta.driveNames[d.destinationId] ?? d.destinationId} to resume`,
        {
          destinationId: d.destinationId,
        },
      );
    dests.push(live);
  }
  const facts = [];
  for (const [sid, root] of roots) facts.push(await collectSourceFacts(sid, root));
  const check = revalidate(plan, {
    sources: facts,
    destinations: await Promise.all(dests.map((d) => app.destinationInfo(d))),
  });
  // Free space shrank by what was already copied; the engine pauses on a real shortage (NO_SPACE).
  const reasons =
    check.status === 'expired' ? check.reasons.filter((r) => r.code !== 'insufficient-space') : [];
  if (reasons.length > 0) {
    const reason = reasons.map((r) => r.message).join('; ');
    expirePlan(app, entry, reason);
    throw new DitError('PLAN_EXPIRED', `Plan expired: ${reason}`, { planId: plan.planId, reasons });
  }
  return { roots, dests };
}

interface IngestReportInput {
  plan: FrozenPlan;
  dests: DestRuntime[];
  summary: JobSummary;
  startedAt: string;
  endedAt: string;
  events: ReportDecisionEvent[];
  statusOf: (itemId: string, driveId: string) => string | undefined;
}

function outcomeOf(it: PlanItem, x: IngestReportInput): ReportFileOutcome {
  const base = { sourceId: it.sourceId, path: it.relPath, bytes: it.sizeBytes };
  switch (it.action) {
    case 'excluded':
      return { ...base, status: 'excluded', reason: it.excludeReason ?? it.reason ?? 'excluded' };
    case 'duplicate':
      return {
        ...base,
        status: 'duplicate',
        reason: `same content as ${it.duplicateOf ?? 'another file'}`,
      };
    case 'already-present':
      return { ...base, status: 'alreadyPresent' };
    case 'inbox':
      return { ...base, status: 'failed', reason: 'left in the inbox (not copied)' };
    default: {
      const writes = it.targets.filter((t) => t.state !== 'existing');
      const st = writes.map((t) => x.statusOf(it.itemId, t.destinationId) ?? 'Pending');
      if (st.every((s) => s === 'Verified')) return { ...base, status: 'copied' };
      if (st.includes('Unreadable'))
        return { ...base, status: 'unreadable', reason: 'source read failed after retries' };
      return { ...base, status: 'failed', reason: `status ${st.join('/')}` };
    }
  }
}

async function writeIngestReport(app: App, x: IngestReportInput): Promise<void> {
  const { plan } = x;
  const files = plan.items.map((it) => outcomeOf(it, x));
  const freeAfter = async (root: string): Promise<number> => {
    try {
      const s = await fs.promises.statfs(root);
      return s.bavail * s.bsize;
    } catch {
      return 0;
    }
  };
  const durationMs = Math.max(1, Date.parse(x.endedAt) - Date.parse(x.startedAt));
  const failedCopies = files.filter(
    (f) => f.status === 'failed' || f.status === 'unreadable',
  ).length;
  const copied = files.filter((f) => f.status === 'copied');
  const input: ReportInput = {
    session: {
      sessionId: plan.sessionId,
      projectName: plan.destinations[0]?.projectFolder ?? app.projectFolderName(plan.project),
      startedAtUtc: x.startedAt,
      finishedAtUtc: x.endedAt,
      appVersion: app.version,
    },
    sources: plan.sources.map((s) => ({
      id: s.sourceId,
      cardLabel: s.label ?? s.sourceId,
      serial: s.fingerprint?.volumeSerial ?? '',
      capacityBytes: s.fingerprint?.capacityBytes ?? 0,
      generation: s.generation ?? 1,
      reader: '',
      totalFiles: s.fileCount,
    })),
    destinations: await Promise.all(
      plan.destinations.map(async (d) => ({
        id: d.destinationId,
        drive: x.dests.find((r) => r.driveId === d.destinationId)?.name ?? d.destinationId,
        fileSystem: d.fsType,
        freeBeforeBytes: d.freeBytes,
        freeAfterBytes: await freeAfter(d.root),
      })),
    ),
    files,
    retries: [],
    timeCorrections: plan.cameras.flatMap((c) =>
      c.clock === null || c.clock.offsetMinutes === 0
        ? []
        : [{ camera: c.label, offsetSeconds: c.clock.offsetMinutes * 60, source: c.clock.source }],
    ),
    integrity: {
      hashAlgorithm: 'xxh128',
      mhlFiles: [
        ...new Set(
          x.summary.mhl.flatMap((m) =>
            m.manifestPath === undefined ? [] : [nodePath.basename(m.manifestPath)],
          ),
        ),
      ],
      verifications: [
        {
          level: 'post-copy (independent re-read)',
          result: x.summary.state === 'cancelled' ? 'skipped' : failedCopies > 0 ? 'fail' : 'pass',
          filesChecked: x.summary.verified,
          filesFailed: x.summary.failed + x.summary.unreadable,
        },
      ],
    },
    timings: plan.destinations.map((d) => ({
      destinationId: d.destinationId,
      bytes: copied.reduce((n, f) => n + f.bytes, 0),
      durationMs,
    })),
    events: x.events,
  };
  const bySource = new Map<string, ReportContext['sourceRows'][number]>();
  for (const s of plan.sources)
    bySource.set(s.sourceId, {
      sourceId: s.sourceId,
      cardId: s.cardId,
      label: s.label ?? s.sourceId,
      cardTotal: s.fileCount,
      copied: 0,
      alreadyPresent: 0,
      duplicates: 0,
      excluded: 0,
      failed: 0,
      unreadable: 0,
    });
  const excludedByReason: Record<string, number> = {};
  for (const f of files) {
    const row = bySource.get(f.sourceId);
    if (row === undefined) continue;
    if (f.status === 'copied') row.copied += 1;
    else if (f.status === 'alreadyPresent') row.alreadyPresent += 1;
    else if (f.status === 'duplicate') row.duplicates += 1;
    else if (f.status === 'excluded') {
      row.excluded += 1;
      excludedByReason[f.reason ?? 'excluded'] =
        (excludedByReason[f.reason ?? 'excluded'] ?? 0) + 1;
    } else if (f.status === 'unreadable') row.unreadable += 1;
    else row.failed += 1;
  }
  await saveAndWriteReport(app, {
    sessionId: plan.sessionId,
    projectId: plan.project.projectId,
    projectRoots: plan.destinations.flatMap((d) => {
      const live = x.dests.find((r) => r.driveId === d.destinationId);
      return live === undefined
        ? []
        : [
            {
              driveId: d.destinationId as DriveId,
              root: nodePath.join(live.root, d.projectFolder),
            },
          ];
    }),
    sourceRows: [...bySource.values()],
    excludedByReason,
    input,
    claudeNarrative: null,
  });
}
