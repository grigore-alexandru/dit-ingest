import nodePath from 'node:path';
import type {
  ApiSyncProposal,
  DriveId,
  EjectResponse,
  Job,
  JobId,
  ProjectId,
  SyncAction,
  SyncActionKind,
} from '@dit/shared';
import { CopyJob, createRealIo, type CommitSink, type VerifiedRecord } from '../engine/index.js';
import { DitError } from '../errors/index.js';
import {
  approve,
  executeSync,
  proposeSync as proposeSyncCore,
  syncApprovable,
  type CopyRunResult,
  type PreparedSync,
  type RunCopy,
  type SyncSideInput,
} from '../sync/index.js';
import { verifyAgainstManifest } from '../verify/index.js';
import type { App, JobRecord } from './app.js';
import { ProgressModel } from './progress.js';
import { appendVerification } from './reports.js';

function newRecord(
  app: App,
  kind: Job['kind'],
  title: string,
  projectId: string | null,
): JobRecord {
  const jobId = crypto.randomUUID() as JobId;
  return {
    job: {
      jobId,
      kind,
      state: 'pending',
      title,
      planId: null,
      projectId: projectId as ProjectId | null,
      sessionId: null,
      createdAt: app.now(),
      startedAt: null,
      endedAt: null,
      error: null,
    },
    model: new ProgressModel(jobId, [], [], []),
    sourceVolumeKeys: [],
    control: null,
    copies: new Map(),
    timer: null,
    lastEmit: 0,
  };
}

/** POST /api/verify: re-hashes every file of a project (or of every project on a drive) against registry + MHL. */
export async function startVerify(
  app: App,
  target: { kind: 'drive'; driveId: string } | { kind: 'project'; projectId: string },
  mode: 'standard' | 'cold',
): Promise<Job> {
  const connected = await app.destRuntimes();
  const replicas =
    target.kind === 'drive'
      ? app.catalog.projects.listReplicasByDrive(target.driveId as DriveId)
      : app.catalog.projects.listReplicas(target.projectId as ProjectId);
  if (target.kind === 'drive' && !connected.some((d) => d.driveId === target.driveId))
    throw new DitError('DESTINATION_GONE', 'Drive is not connected', { driveId: target.driveId });
  const work = replicas.flatMap((r) => {
    const d = connected.find((c) => c.driveId === r.driveId);
    return d === undefined ? [] : [{ d, r }];
  });
  if (work.length === 0)
    throw new DitError('NOT_FOUND', 'Nothing to verify: no connected copy of this project/drive', {
      target,
    });
  const name =
    target.kind === 'drive'
      ? (work[0]?.d.name ?? target.driveId)
      : (app.state.get().projects.find((p) => p.settings.projectId === target.projectId)?.settings
          .name ?? 'project');
  const record = newRecord(
    app,
    'verify',
    `Verify (${mode}) ${name}`,
    target.kind === 'project' ? target.projectId : null,
  );
  app.jobs.set(record.job.jobId, record);
  const run = async (): Promise<void> => {
    app.holdSleep(true);
    app.setJobState(record, 'running');
    let files = 0;
    let ok = 0;
    let bytes = 0;
    const problems: string[] = [];
    const perProject = new Map<string, { checked: number; failed: number }>();
    try {
      for (const { d, r } of work) {
        const reg = await app.openRegistry(d);
        const res = await verifyAgainstManifest(nodePath.join(d.root, r.relPath), {
          cold: mode === 'cold',
          registry: { registry: reg, driveId: d.driveId, projectRelPath: r.relPath },
          recordGeneration: { creator: app.mhlCreator, guard: app.guard },
          clock: app.clock,
          onProgress: (p) => {
            record.model.extraTotals = {
              files: files + p.filesTotal,
              filesVerified: ok + p.filesDone,
              filesFailed: problems.length,
              bytes: bytes + p.bytesTotal,
              bytesDone: bytes + p.bytesDone,
            };
            app.scheduleProgress(record);
          },
        });
        files += res.filesExpected;
        ok += res.filesOk;
        bytes += res.bytesChecked;
        for (const i of res.issues) problems.push(`${d.name}: ${i.kind} ${i.relPath}`);
        const agg = perProject.get(r.projectId) ?? { checked: 0, failed: 0 };
        agg.checked += res.filesChecked;
        agg.failed += res.issues.length;
        perProject.set(r.projectId, agg);
      }
      record.model.extraTotals = {
        files,
        filesVerified: ok,
        filesFailed: problems.length,
        bytes,
        bytesDone: bytes,
      };
      for (const [projectId, agg] of perProject) {
        await appendVerification(app, projectId, {
          level: mode === 'cold' ? 'cold re-verify (manifest)' : 'manifest re-verify',
          result: agg.failed === 0 ? 'pass' : 'fail',
          filesChecked: agg.checked,
          filesFailed: agg.failed,
        });
      }
      record.job.error = problems.length === 0 ? null : problems.slice(0, 20).join('; ');
      app.setJobState(record, problems.length === 0 ? 'completed' : 'failed', record.job.error);
      await app.notifier.notify({
        title: problems.length === 0 ? 'Verification passed' : 'Verification found problems',
        body: `${String(ok)} of ${String(files)} files OK · ${name}`,
        kind: problems.length === 0 ? 'finished' : 'error',
      });
    } catch (e) {
      record.job.error = (e as Error).message;
      app.setJobState(record, 'failed', record.job.error);
    } finally {
      app.holdSleep(false);
    }
  };
  void run();
  return app.apiJob(record.job.jobId);
}

// ------------------------------------------------------------------------------------------------ sync

const KIND: Record<SyncActionKind, ApiSyncProposal['actions'][number]['kind']> = {
  'copy-new': 'copy',
  move: 'move',
  'rename-project': 'move',
  'copy-modified': 'update',
  conflict: 'conflict',
  delete: 'delete',
  'restore-missing': 'restore',
  'restore-corrupt': 'restore',
};

function toApiAction(a: SyncAction): ApiSyncProposal['actions'][number] {
  return {
    actionId: a.actionId,
    kind: KIND[a.kind],
    fromDriveId: a.fromDriveId,
    toDriveId: a.toDriveId,
    path: a.previousRelPath ?? a.relPath,
    newPath: a.kind === 'move' || a.kind === 'rename-project' ? a.relPath : null,
    sizeBytes: a.source?.sizeBytes ?? a.target?.sizeBytes ?? 0,
    reason: a.reason,
    selectedByDefault: !a.requiresApproval,
    conflictChoices: a.kind === 'conflict' ? [a.fromDriveId, a.toDriveId] : null,
  };
}

const proposals = new WeakMap<
  App,
  Map<string, { prep: PreparedSync; sides: [SyncSideInput, SyncSideInput] }>
>();
const store = (app: App) => {
  let m = proposals.get(app);
  if (m === undefined) {
    m = new Map();
    proposals.set(app, m);
  }
  return m;
};

async function sidesOf(app: App, projectId: string): Promise<[SyncSideInput, SyncSideInput]> {
  const replicas = app.catalog.projects.listReplicas(projectId as ProjectId);
  const master = replicas.find((r) => r.role === 'master') ?? replicas[0];
  const backup = replicas.find((r) => r !== master);
  if (master === undefined || backup === undefined)
    throw new DitError('NOT_FOUND', 'The project needs copies on two drives to sync', {
      projectId,
    });
  const connected = await app.destRuntimes();
  const side = async (r: typeof master, role: 'master' | 'backup'): Promise<SyncSideInput> => {
    const d = connected.find((c) => c.driveId === r.driveId);
    return {
      driveId: r.driveId,
      role,
      driveRoot: d?.root ?? null,
      projectRelPath: r.relPath,
      registry: d === undefined ? null : await app.openRegistry(d),
      physicalDiskKey: d?.volume.physicalDiskKey ?? null,
      deviceKind: d?.volume.kind ?? 'unknown',
    };
  };
  return [await side(master, 'master'), await side(backup, 'backup')];
}

export async function proposeSync(app: App, projectId: string): Promise<ApiSyncProposal> {
  const project = app.state.get().projects.find((p) => p.settings.projectId === projectId);
  if (project === undefined) throw new DitError('NOT_FOUND', 'Unknown project', { projectId });
  const sides = await sidesOf(app, projectId);
  const prep = await proposeSyncCore({
    projectId: projectId as ProjectId,
    master: sides[0],
    replica: sides[1],
    clock: app.clock,
  });
  store(app).set(prep.proposal.proposalId, { prep, sides });
  const p = prep.proposal;
  const name = (id: string): string => app.catalog.drives.get(id as DriveId)?.name ?? id;
  return {
    proposalId: p.proposalId,
    proposalHash: p.proposalHash,
    projectId: p.projectId,
    projectName: project.settings.name,
    createdAt: p.createdAtUtc,
    replicas: sides.map((s) => ({
      driveId: s.driveId,
      name: name(s.driveId),
      role: s.role,
      status: s.role === 'master' ? 'in-sync' : p.replica.status,
      connected: s.driveRoot !== null,
      lastSyncedAt: p.baseSyncedAtUtc,
      files: 0,
      bytes: 0,
    })),
    actions: p.actions.map(toApiAction),
    pendingReason:
      p.pendingReason === null
        ? null
        : `${name(p.pendingReason === 'master-not-connected' ? sides[0].driveId : sides[1].driveId)} not connected — sync pending`,
  };
}

/** A copy run for sync: the same transactional engine (`.part` → verify → no-replace rename). */
function runCopyFor(app: App): RunCopy {
  return async (input): Promise<CopyRunResult> => {
    const records: VerifiedRecord[] = [];
    const sink: CommitSink = {
      commitBatch: (rs) => {
        records.push(...rs);
        return Promise.resolve();
      },
      isVerified: () => Promise.resolve(false),
    };
    const job = new CopyJob(input, {
      io: createRealIo(),
      guard: app.guard,
      sink,
      journalDir: app.paths.journalsDir,
      copy: app.config.copy,
      clock: app.clock,
      mhlCreator: app.mhlCreator,
    });
    await job.start();
    return {
      verified: records,
      failed: job
        .statuses()
        .filter(
          (s) => s.status === 'Failed' || s.status === 'Unreadable' || s.status === 'Mismatch',
        )
        .map((s) => ({
          itemId: s.itemId,
          destinationId: s.destinationId,
          code: s.status.toUpperCase(),
        })),
    };
  };
}

/** Approval with the proposal hash the user saw; deletions/conflicts only when listed in `actionIds`. */
export function approveSync(
  app: App,
  proposalId: string,
  body: { proposalHash: string; actionIds: string[] },
): Job {
  const entry = store(app).get(proposalId);
  if (entry === undefined) throw new DitError('NOT_FOUND', 'Unknown sync proposal', { proposalId });
  if (entry.prep.proposal.proposalHash !== body.proposalHash)
    throw new DitError('PLAN_HASH_MISMATCH', 'The proposal changed since it was shown', {
      proposalId,
    });
  const token = approve(syncApprovable(entry.prep.proposal), body.actionIds, app.clock);
  store(app).delete(proposalId);
  const record = newRecord(
    app,
    'sync',
    `Sync ${String(body.actionIds.length)} actions`,
    entry.prep.projectId,
  );
  app.jobs.set(record.job.jobId, record);
  void (async () => {
    app.holdSleep(true);
    app.setJobState(record, 'running');
    try {
      const res = await executeSync(entry.prep, token, {
        master: entry.sides[0],
        replica: entry.sides[1],
        runCopy: runCopyFor(app),
        guard: app.guard,
        clock: app.clock,
        sessionId: crypto.randomUUID(),
        creator: app.mhlCreator,
        catalog: app.catalog,
        retentionDays: app.config.safety.quarantineRetentionDays,
      });
      const failed = res.results.filter((r) => r.outcome === 'failed' || r.outcome === 'expired');
      record.model.extraTotals = {
        files: res.results.length,
        filesVerified: res.results.filter((r) => r.outcome === 'done').length,
        filesFailed: failed.length,
        bytes: 0,
        bytesDone: 0,
      };
      record.job.error =
        failed.length === 0
          ? null
          : failed.map((f) => `${f.actionId}: ${f.code ?? f.outcome}`).join('; ');
      app.setJobState(record, failed.length === 0 ? 'completed' : 'failed', record.job.error);
    } catch (e) {
      record.job.error = (e as Error).message;
      app.setJobState(record, 'failed', record.job.error);
    } finally {
      app.holdSleep(false);
    }
  })();
  return app.apiJob(record.job.jobId);
}

// ------------------------------------------------------------------------------------------------ eject

/**
 * POST /api/eject: refused (NOT_SAFE_TO_EJECT) while a job reads the source, or — unless `allowUnverified` —
 * while its files are not verified on `requiredCopies` distinct physical drives (G7). Folder sources are
 * simply removed from the source list (nothing on disk is touched).
 */
export async function eject(
  app: App,
  volumeKey: string,
  allowUnverified: boolean,
): Promise<EjectResponse> {
  const src = app.sourceRuntimes().find((s) => s.volumeKey === volumeKey);
  if (src === undefined)
    throw new DitError('NOT_FOUND', 'No attached source with this volume key', { volumeKey });
  const busy = [...app.jobs.values()].some(
    (j) =>
      j.sourceVolumeKeys.includes(volumeKey) &&
      (j.job.state === 'running' || j.job.state === 'pending'),
  );
  if (busy) throw new DitError('NOT_SAFE_TO_EJECT', 'A job is reading this source', { volumeKey });
  if (!allowUnverified) {
    const health = src.entry?.card ? app.cardHealth(src.entry.card.cardId) : null;
    const folderCopies = [...app.jobs.values()].filter(
      (j) => j.sourceVolumeKeys.includes(volumeKey) && j.job.kind === 'ingest',
    );
    const folderSafe =
      folderCopies.length > 0 &&
      folderCopies.every((j) => j.job.state === 'completed') &&
      folderCopies.every((j) =>
        [...j.copies.values()].every((c) => c.disks.size >= app.config.safety.requiredCopies),
      );
    const safe = health === null ? folderSafe : health === 'safe-to-format';
    if (!safe)
      throw new DitError(
        'NOT_SAFE_TO_EJECT',
        `Not every file of this source is verified on ${String(app.config.safety.requiredCopies)} physical drives`,
        { volumeKey, health },
      );
  }
  if (src.kind === 'folder') {
    app.state.update((s) => {
      s.folderSources = s.folderSources.filter((p) => p !== src.root);
    });
    app.emit({ type: 'device.detached', volumeKey });
    return { ejected: true, volumeKey, reason: null };
  }
  try {
    await app.provider.eject(src.volume);
  } catch (e) {
    return { ejected: false, volumeKey, reason: (e as Error).message };
  }
  await app.devices.refresh().catch(() => undefined);
  return { ejected: true, volumeKey, reason: null };
}
