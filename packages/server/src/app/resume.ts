import {
  committedRecords,
  createRealIo,
  HashPool,
  recover,
  type CommitSink,
  type RecoveryReport,
} from '../engine/index.js';
import { isDitError } from '../errors/index.js';
import type { FrozenPlan } from '@dit/shared';
import type { App, JobRecord, PlanEntry } from './app.js';
import { copyCollector } from './card-copies.js';
import { copyRunOf } from './copy-runs.js';
import type { PersistedJob } from './persist.js';
import { launchIngest, newIngestRecord, resumableAt, TERMINAL } from './ingest.js';
import { RegistrySink } from './sink.js';

/**
 * Engine recovery (spec "Întreruperi", G9) over the given destination roots: orphan `.part` files are removed,
 * final-named files that were never committed are re-verified and committed, unfinished jobs are listed.
 * Only runs while no job is copying (it removes every orphan temp file under the roots).
 */
export async function recoverAt(app: App, roots: string[]): Promise<RecoveryReport | null> {
  if ([...app.jobs.values()].some((r) => r.job.state === 'running')) return null;
  const sinks = new Map<string, CommitSink>();
  const sinkFor = (sessionId: string): CommitSink => {
    const known = sinks.get(sessionId);
    if (known !== undefined) return known;
    const entry = [...app.plans.values()].find(
      (e) => e.plan.approval !== null && e.plan.sessionId === sessionId,
    );
    const sink: CommitSink =
      entry === undefined
        ? {
            // A session without a known plan: its files stay uncommitted (reported, never marked Verified).
            commitBatch: () => Promise.reject(new Error(`no plan for session ${sessionId}`)),
            isVerified: () => Promise.resolve(false),
          }
        : new RegistrySink(entry.plan, (id) => app.registry(id), app.catalog);
    sinks.set(sessionId, sink);
    return sink;
  };
  const hashes = await HashPool.create({
    slotSize: app.config.copy.blockSizeBytes,
    copySlots: 1,
    backgroundSlots: 1,
    verifySlots: 2,
  });
  try {
    const report = await recover({
      journalDir: app.paths.journalsDir,
      io: createRealIo(),
      guard: app.guard,
      sink: sinkFor,
      hashes,
      destinationRoots: roots,
      nowUtc: app.now(),
    });
    if (report.removedParts.length + report.recommitted.length + report.unresolved.length > 0)
      app.logger.info(
        {
          removedParts: report.removedParts.length,
          recommitted: report.recommitted.length,
          unresolved: report.unresolved,
        },
        'recovery',
      );
    return report;
  } finally {
    await hashes.close();
  }
}

/** Finished jobs are not listed again, but what they copied still counts (G7). */
function restorePastRuns(app: App, jobs: readonly PersistedJob[]): void {
  for (const job of jobs) {
    const plan = app.plans.get(job.planId ?? '')?.plan;
    if (!TERMINAL.has(job.state) || !plan?.approval) continue;
    try {
      const collected = copyCollector(plan as FrozenPlan);
      collected.add(committedRecords(app.paths.journalsDir, plan.sessionId));
      app.pastRuns.push(copyRunOf(job, plan, collected.copies));
    } catch (e) {
      app.logger.warn({ err: (e as Error).message, jobId: job.jobId }, 'copies not restored');
    }
  }
}

/**
 * Startup: plans and ingest jobs come back from app data; recovery runs over the connected destinations of
 * unfinished jobs (no other drive is touched); every unfinished job becomes `interrupted` with a working
 * resume action.
 */
export async function restoreAtStartup(app: App): Promise<void> {
  for (const e of app.persist.loadPlans()) app.plans.set(e.plan.planId, e);
  const jobs = app.persist.loadJobs();
  restorePastRuns(app, jobs);
  app.addSyncedCopies(app.persist.loadSyncedCopies());
  await app.destRuntimes();
  const unfinished = jobs.flatMap((job) => {
    if (TERMINAL.has(job.state) || app.jobs.has(job.jobId)) return [];
    const entry = app.plans.get(job.planId ?? '');
    return entry === undefined || entry.plan.approval === null ? [] : [{ job, entry }];
  });
  const used = new Set(
    unfinished.flatMap((u) => u.entry.plan.destinations.map((d) => d.destinationId)),
  );
  const dests = (await app.destRuntimes()).filter((d) => used.has(d.driveId));
  for (const d of dests) await app.openRegistry(d).catch(() => undefined);
  try {
    if (dests.length > 0)
      await recoverAt(
        app,
        dests.map((d) => d.root),
      );
  } catch (e) {
    app.logger.error({ err: (e as Error).message }, 'startup recovery failed');
  }
  for (const { job, entry } of unfinished) {
    const record = newIngestRecord(app, entry, {
      ...job,
      state: 'interrupted',
      error: 'Interrupted (engine stopped)',
    });
    record.control = restoredControl(app, entry, record);
    app.jobs.set(job.jobId, record);
    app.saveJob(record);
  }
}

const resuming = new WeakSet<JobRecord>();

function restoredControl(
  app: App,
  entry: PlanEntry,
  record: JobRecord,
): NonNullable<JobRecord['control']> {
  return {
    pause: () => Promise.resolve(),
    resume: async () => {
      if (resuming.has(record)) return;
      resuming.add(record);
      try {
        const { roots, dests } = await resumableAt(app, entry);
        for (const d of dests) await app.openRegistry(d);
        await recoverAt(
          app,
          dests.map((d) => d.root),
        );
        record.job.error = null;
        launchIngest(app, entry, record, dests, roots);
      } finally {
        resuming.delete(record);
      }
    },
    cancel: () => {
      entry.meta.state = 'executed';
      app.savePlan(entry);
      app.setJobState(record, 'cancelled', 'Cancelled after an interruption');
      return Promise.resolve();
    },
  };
}

/** A card or destination came (back): interrupted ingest jobs whose sources and destinations are all present resume. */
export async function autoResume(app: App): Promise<void> {
  for (const r of app.jobs.values()) {
    if (r.job.kind !== 'ingest' || r.job.state !== 'interrupted' || r.control === null) continue;
    try {
      await r.control.resume();
      app.logger.info({ jobId: r.job.jobId }, 'interrupted job resumed automatically');
    } catch (e) {
      // G10: the card or a destination changed; the job cannot continue on this plan (re-plan instead).
      if (isDitError(e) && e.code === 'PLAN_EXPIRED') app.setJobState(r, 'failed', e.message);
      app.logger.debug(
        { jobId: r.job.jobId, err: (e as Error).message },
        'interrupted job not resumable yet',
      );
    }
  }
}
