import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type {
  ApprovalToken,
  DriveId,
  FileHash,
  IsoUtc,
  ProjectId,
  QuarantineEntry,
  QuarantineReason,
  WriteGuard,
} from '@dit/shared';
import type { Clock } from '../clock/index.js';
import { DitError } from '../errors/index.js';
import type { NativeOs } from '../platform/ffi/index.js';
import { hashFileUncached } from '../verify/hash-file.js';
import { assertApproved, contentHash } from './approval.js';
import { freePath, moveNoReplace, pruneEmptyDirs, writeJsonAtomic } from './fs-ops.js';

export const QUARANTINE_DIR = '_DIT/Quarantine';
export const QUARANTINE_MANIFEST = 'quarantine.json';
export const QUARANTINE_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;

export interface QuarantineInput {
  driveRoot: string;
  driveId: DriveId;
  /** Relative to the drive root. */
  driveRelPath: string;
  hash: FileHash | null;
  sizeBytes: number;
  reason: QuarantineReason;
  projectId: ProjectId | null;
  /** Id of the approved proposal (callers have already checked the approval token). */
  approvalRef: string;
  guard: WriteGuard;
  clock: Clock;
  retentionDays?: number;
  nativeOs?: NativeOs;
}

async function readDayManifest(dayDir: string): Promise<QuarantineEntry[]> {
  try {
    return JSON.parse(
      await fs.readFile(nodePath.join(dayDir, QUARANTINE_MANIFEST), 'utf8'),
    ) as QuarantineEntry[];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

/**
 * Moves an approved deletion into `<drive>/_DIT/Quarantine/<YYYY-MM-DD>/<relPath>` (same volume, no-replace)
 * and records it in that day's manifest. The only path by which a file leaves its place (G3).
 */
export async function quarantineFile(input: QuarantineInput): Promise<QuarantineEntry> {
  const src = nodePath.join(input.driveRoot, input.driveRelPath);
  const st = await fs.stat(src).catch(() => null);
  if (st?.isFile() !== true) {
    throw new DitError('NOT_FOUND', 'File to quarantine not found', { path: input.driveRelPath });
  }
  if (st.size !== input.sizeBytes) {
    throw new DitError('SOURCE_CHANGED', 'File changed since the proposal', {
      path: input.driveRelPath,
    });
  }
  const now = input.clock.nowUtcIso();
  const day = now.slice(0, 10);
  const dayDir = nodePath.join(input.driveRoot, QUARANTINE_DIR, day);
  const target = await freePath(nodePath.join(dayDir, input.driveRelPath));
  await moveNoReplace(src, target, input.guard, input.nativeOs);
  const retentionDays = input.retentionDays ?? QUARANTINE_RETENTION_DAYS;
  const entry: QuarantineEntry = {
    entryId: randomUUID(),
    driveId: input.driveId,
    projectId: input.projectId,
    originalRelPath: input.driveRelPath,
    quarantineRelPath: nodePath.relative(input.driveRoot, target).split(nodePath.sep).join('/'),
    hash: input.hash,
    sizeBytes: input.sizeBytes,
    reason: input.reason,
    quarantinedAtUtc: now as IsoUtc,
    retentionDays,
    purgeAfterUtc: new Date(Date.parse(now) + retentionDays * DAY_MS).toISOString() as IsoUtc,
    approvalRef: input.approvalRef,
    purgedAtUtc: null,
  };
  try {
    const entries = await readDayManifest(dayDir);
    await writeJsonAtomic(
      nodePath.join(dayDir, QUARANTINE_MANIFEST),
      [...entries, entry],
      input.guard,
    );
  } catch (e) {
    await moveNoReplace(target, src, input.guard, input.nativeOs).catch(() => undefined);
    throw e;
  }
  await pruneEmptyDirs(nodePath.dirname(src), input.driveRoot, input.guard);
  return entry;
}

/** Every quarantine entry of a drive (all days). */
export async function listQuarantine(driveRoot: string): Promise<QuarantineEntry[]> {
  const root = nodePath.join(driveRoot, QUARANTINE_DIR);
  let days: string[] = [];
  try {
    days = (await fs.readdir(root)).filter((d) => /^\d{4}-\d{2}-\d{2}$/u.test(d)).sort();
  } catch {
    return [];
  }
  const out: QuarantineEntry[] = [];
  for (const d of days) out.push(...(await readDayManifest(nodePath.join(root, d))));
  return out;
}

export interface PurgeProposal {
  proposalId: string;
  proposalHash: string;
  /** Entries whose retention has elapsed; nothing else is ever offered for purge. */
  entries: QuarantineEntry[];
}

export async function proposePurge(driveRoot: string, clock: Clock): Promise<PurgeProposal> {
  const now = clock.nowMs();
  const entries = (await listQuarantine(driveRoot)).filter(
    (e) => e.purgedAtUtc === null && Date.parse(e.purgeAfterUtc) <= now,
  );
  const proposalId = randomUUID();
  return { proposalId, entries, proposalHash: contentHash(proposalId, entries) };
}

export const purgeApprovable = (p: PurgeProposal) => ({
  proposalId: p.proposalId,
  proposalHash: p.proposalHash,
  content: p.entries,
  actionIds: p.entries.map((e) => e.entryId),
});

/**
 * Permanently deletes quarantined files whose retention elapsed, ONLY with an explicit approval token.
 * Each file is re-hashed first (when its hash is known): a changed file is not deleted.
 */
export async function purgeQuarantine(input: {
  driveRoot: string;
  proposal: PurgeProposal;
  token: ApprovalToken | null;
  guard: WriteGuard;
  clock: Clock;
  nativeOs?: NativeOs;
}): Promise<{ purged: string[]; skipped: { entryId: string; reason: string }[] }> {
  const approved = assertApproved(purgeApprovable(input.proposal), input.token);
  const purged: string[] = [];
  const skipped: { entryId: string; reason: string }[] = [];
  const now = input.clock.nowMs();
  const byDay = new Map<string, Set<string>>();
  for (const e of input.proposal.entries) {
    if (!approved.has(e.entryId)) continue;
    if (Date.parse(e.purgeAfterUtc) > now) {
      skipped.push({ entryId: e.entryId, reason: 'retention-not-elapsed' });
      continue;
    }
    const abs = nodePath.join(input.driveRoot, e.quarantineRelPath);
    if (e.hash !== null) {
      const h = await hashFileUncached(
        abs,
        input.nativeOs ? { nativeOs: input.nativeOs } : {},
      ).catch(() => null);
      if (h?.hash !== e.hash) {
        skipped.push({ entryId: e.entryId, reason: h === null ? 'missing' : 'content-changed' });
        continue;
      }
    }
    input.guard.assertWritable(abs);
    await fs.unlink(abs);
    purged.push(e.entryId);
    const day = e.quarantinedAtUtc.slice(0, 10);
    byDay.set(day, (byDay.get(day) ?? new Set()).add(e.entryId));
    await pruneEmptyDirs(
      nodePath.dirname(abs),
      nodePath.join(input.driveRoot, QUARANTINE_DIR, day),
      input.guard,
    );
  }
  const stamp = input.clock.nowUtcIso() as IsoUtc;
  for (const [day, ids] of byDay) {
    const dir = nodePath.join(input.driveRoot, QUARANTINE_DIR, day);
    const entries = (await readDayManifest(dir)).map((e) =>
      ids.has(e.entryId) ? { ...e, purgedAtUtc: stamp } : e,
    );
    await writeJsonAtomic(nodePath.join(dir, QUARANTINE_MANIFEST), entries, input.guard);
  }
  return { purged, skipped };
}
