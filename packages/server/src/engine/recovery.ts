import nodePath from 'node:path';
import type { JobState } from '@dit/shared';
import type { HashPool } from './hash-pool.js';
import { guardIo, type IoProvider } from './io.js';
import {
  Journal,
  journalPath,
  listJournals,
  readJournal,
  recordKey,
  type RenameInfo,
} from './journal.js';
import { isPartName } from './names.js';
import type { CommitSink, VerifiedRecord, WriteGuard } from './types.js';
import { hashFileUncached } from './verify.js';

export interface InterruptedJob {
  jobId: string;
  planId: string;
  planHash: string;
  sessionId: string;
  lastState: JobState;
}

export interface RecoveryReport {
  removedParts: string[];
  recommitted: VerifiedRecord[];
  /** Final-named files that could not be confirmed (left untouched, not committed). */
  unresolved: string[];
  interruptedJobs: InterruptedJob[];
}

const TERMINAL: readonly JobState[] = ['completed', 'failed', 'cancelled'];

function under(root: string, p: string): boolean {
  const rel = nodePath.relative(root, p);
  return rel !== '' && !rel.startsWith('..') && !nodePath.isAbsolute(rel);
}

async function exists(io: IoProvider, p: string): Promise<boolean> {
  try {
    await io.stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Startup recovery: final-named files renamed but not committed are quickly re-verified against the
 * journal's source hash and committed; orphan `~dit-<uuid>.part` files (exact pattern, only inside the given
 * destination roots) are deleted; unfinished jobs are listed as interrupted.
 */
export async function recover(opts: {
  journalDir: string;
  io: IoProvider;
  guard: WriteGuard;
  /** Registry adapter, or one per session (journal) when sessions belong to different plans. */
  sink: CommitSink | ((sessionId: string) => CommitSink);
  hashes: HashPool;
  /** Currently connected destination roots; nothing outside them is touched. */
  destinationRoots: string[];
  nowUtc: string;
}): Promise<RecoveryReport> {
  const io = guardIo(opts.io, opts.guard);
  const report: RecoveryReport = {
    removedParts: [],
    recommitted: [],
    unresolved: [],
    interruptedJobs: [],
  };
  const inRoots = (p: string): boolean => opts.destinationRoots.some((r) => under(r, p));
  const signal = new AbortController().signal;

  for (const path of listJournals(opts.journalDir)) {
    const records = readJournal(path);
    const sessionId = nodePath.basename(path, '.jsonl');
    const journal = new Journal(opts.journalDir, sessionId, opts.guard);
    const sink = typeof opts.sink === 'function' ? opts.sink(sessionId) : opts.sink;
    try {
      const committed = new Set<string>();
      const renamed = new Map<string, RenameInfo>();
      const attempts = new Map<string, RenameInfo[]>();
      const parts = new Set<string>();
      for (const r of records) {
        if (r.t === 'committed') for (const [i, d] of r.keys) committed.add(recordKey(i, d));
        else if (r.t === 'renamed')
          renamed.set(recordKey(r.record.itemId, r.record.destinationId), r);
        else if (r.t === 'rename') {
          const k = recordKey(r.record.itemId, r.record.destinationId);
          attempts.set(k, [...(attempts.get(k) ?? []), r]);
        } else if (r.t === 'part') parts.add(r.part);
        else if (r.t === 'part-removed') parts.delete(r.part);
      }

      // Final-named but uncommitted: re-verify, then commit (renames are evaluated before deleting parts).
      const byJob = new Map<string, { info: RenameInfo; final: string }[]>();
      for (const [key, tries] of attempts) {
        if (committed.has(key)) continue;
        const last = tries.at(-1);
        if (!last || !inRoots(last.final)) continue;
        if (await sink.isVerified(last.record.itemId, last.record.destinationId)) continue;
        const done = renamed.get(key);
        let info: RenameInfo | undefined = done;
        if (!info) {
          // rename attempted, outcome unknown: it happened only if our part is gone and the final exists
          if (await exists(io, last.part)) continue;
          info = last;
        }
        if (!(await exists(io, info.final))) continue;
        let ok = false;
        try {
          const r = await hashFileUncached(
            io,
            opts.hashes,
            opts.hashes.verifySlots,
            info.final,
            signal,
          );
          ok = r.xxh128 === info.record.xxh128 && r.sizeBytes === info.record.sizeBytes;
        } catch {
          ok = false;
        }
        if (!ok) {
          report.unresolved.push(info.final);
          continue;
        }
        if (!done) journal.append({ t: 'renamed', ...info });
        const list = byJob.get(info.jobId) ?? [];
        list.push({ info, final: info.final });
        byJob.set(info.jobId, list);
      }
      for (const [jobId, list] of byJob) {
        for (const dir of new Set(list.map((l) => nodePath.dirname(l.final))))
          await io.fsyncDir(dir);
        const recs = list.map((l) => l.info.record);
        await sink.commitBatch(recs);
        journal.append({
          t: 'committed',
          jobId,
          keys: recs.map((r) => [r.itemId, r.destinationId]),
        });
        journal.sync();
        report.recommitted.push(...recs);
      }

      // Orphan temp files listed in the journal.
      for (const p of parts) {
        if (!inRoots(p) || !isPartName(nodePath.basename(p))) continue;
        if (await exists(io, p)) {
          await io.unlink(p);
          report.removedParts.push(p);
        }
        journal.append({ t: 'part-removed', jobId: 'recovery', part: p });
      }

      // Unfinished jobs.
      const jobs = new Map<string, InterruptedJob>();
      for (const r of records) {
        if (r.t === 'job')
          jobs.set(r.jobId, {
            jobId: r.jobId,
            planId: r.planId,
            planHash: r.planHash,
            sessionId: r.sessionId,
            lastState: 'pending',
          });
        else if (r.t === 'state') {
          const j = jobs.get(r.jobId);
          if (j) j.lastState = r.state;
        }
      }
      for (const j of jobs.values()) {
        if (TERMINAL.includes(j.lastState)) continue;
        journal.append({
          t: 'state',
          jobId: j.jobId,
          state: 'interrupted',
          reason: 'recovered',
          at: opts.nowUtc,
        });
        report.interruptedJobs.push({ ...j, lastState: 'interrupted' });
      }
      journal.append({ t: 'recovered', at: opts.nowUtc });
    } finally {
      journal.close();
    }
  }

  // Orphans not in any journal: exact pattern, inside the given roots only.
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await io.readdir(dir);
    } catch {
      return;
    }
    for (const e of entries) {
      const p = nodePath.join(dir, e.name);
      if (e.isSymbolicLink) continue;
      if (e.isDirectory) await walk(p);
      else if (e.isFile && isPartName(e.name)) {
        await io.unlink(p);
        report.removedParts.push(p);
      }
    }
  };
  for (const root of opts.destinationRoots) await walk(root);
  return report;
}

/** Copies of a session already committed to the registry (from its journal): skipped when the job resumes. */
export function committedRecords(journalDir: string, sessionId: string): VerifiedRecord[] {
  const path = journalPath(journalDir, sessionId);
  if (!listJournals(journalDir).includes(path)) return [];
  const renamed = new Map<string, VerifiedRecord>();
  const committed = new Set<string>();
  for (const r of readJournal(path)) {
    if (r.t === 'renamed')
      renamed.set(recordKey(r.record.itemId, r.record.destinationId), r.record);
    else if (r.t === 'committed') for (const [i, d] of r.keys) committed.add(recordKey(i, d));
  }
  return [...committed].flatMap((k) => {
    const rec = renamed.get(k);
    return rec === undefined ? [] : [rec];
  });
}
