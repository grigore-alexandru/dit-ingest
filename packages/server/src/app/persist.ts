import fs from 'node:fs';
import nodePath from 'node:path';
import type { Job, WriteGuard } from '@dit/shared';
import type { PlanEntry } from './app.js';
import type { SyncedCopy } from './card-copies.js';
import { writeJsonAtomic } from './store.js';

/** Persisted ingest job: the API job without its live progress (rebuilt from the plan on restart). */
export type PersistedJob = Omit<Job, 'progress'>;

const SAFE_ID = /^[A-Za-z0-9-]{1,80}$/;

/**
 * Plans (drafts with their edits, frozen plans) and ingest job records in the app data folder, one JSON file
 * each, written atomically (G9: a restart finds every plan and every unfinished job again).
 */
export class AppPersistence {
  readonly #plansDir: string;
  readonly #jobsDir: string;
  readonly #syncedDir: string;
  readonly #guard: WriteGuard;

  constructor(dataDir: string, guard: WriteGuard) {
    this.#plansDir = nodePath.join(dataDir, 'plans');
    this.#jobsDir = nodePath.join(dataDir, 'jobs');
    this.#syncedDir = nodePath.join(dataDir, 'synced');
    this.#guard = guard;
  }

  savePlan(entry: PlanEntry): void {
    const id = entry.plan.planId;
    if (!SAFE_ID.test(id)) return;
    writeJsonAtomic(
      nodePath.join(this.#plansDir, `${id}.json`),
      { schema: 1, ...entry },
      this.#guard,
    );
  }

  saveJob(job: PersistedJob): void {
    if (!SAFE_ID.test(job.jobId)) return;
    writeJsonAtomic(
      nodePath.join(this.#jobsDir, `${job.jobId}.json`),
      { schema: 1, job },
      this.#guard,
    );
  }

  /** The verified copies one sync run made. */
  saveSyncedCopies(runId: string, copies: readonly SyncedCopy[]): void {
    if (!SAFE_ID.test(runId) || copies.length === 0) return;
    writeJsonAtomic(
      nodePath.join(this.#syncedDir, `${runId}.json`),
      { schema: 1, copies },
      this.#guard,
    );
  }

  loadSyncedCopies(): SyncedCopy[] {
    return readAll<{ schema: 1; copies: SyncedCopy[] }>(this.#syncedDir).flatMap((x) => x.copies);
  }

  loadPlans(): PlanEntry[] {
    return readAll<PlanEntry & { schema: 1 }>(this.#plansDir).map(({ plan, meta, roots }) => ({
      plan,
      meta,
      roots,
    }));
  }

  loadJobs(): PersistedJob[] {
    return readAll<{ schema: 1; job: PersistedJob }>(this.#jobsDir).map((x) => x.job);
  }
}

function readAll<T>(dir: string): T[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const n of names.filter((x) => x.endsWith('.json')).sort()) {
    try {
      out.push(JSON.parse(fs.readFileSync(nodePath.join(dir, n), 'utf8')) as T);
    } catch {
      // a torn temp file never carries the .json name (atomic rename); anything unreadable is skipped
    }
  }
  return out;
}
