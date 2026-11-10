import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type {
  ApprovalToken,
  DriveId,
  IsoUtc,
  ProjectId,
  ReplanMove,
  ReplanPreview,
  ReplanSideCheck,
  WriteGuard,
} from '@dit/shared';
import type { Clock } from '../clock/index.js';
import { DitError, isDitError } from '../errors/index.js';
import { readHistory, writeGeneration, type MhlCreator, type MhlEntry } from '../mhl/index.js';
import { foldKey } from '../naming/index.js';
import type { NativeOs } from '../platform/ffi/index.js';
import { hashFileUncached } from '../verify/hash-file.js';
import { expectedFromHistory } from '../verify/manifest.js';
import { walkProjectTree } from '../verify/walk.js';
import { assertApproved, contentHash, type Approvable } from './approval.js';
import { moveNoReplace, nameTaken, pruneEmptyDirs } from './fs-ops.js';
import { recordMove } from './records.js';
import type { SyncSideInput } from './state.js';

export const RESOLVE_RELINK_WARNING =
  'Files will move to new folders. An existing DaVinci Resolve project that uses them will need relink.';

export function replanApprovable(p: ReplanPreview): Approvable {
  return {
    proposalId: p.proposalId,
    proposalHash: p.proposalHash,
    content: p.moves,
    actionIds: p.moves.map((m) => m.moveId),
  };
}

/**
 * Re-plan preview (e.g. wrong time zone discovered after copy): checks every move on every connected
 * replica (source present with the same hash, target free). Nothing is moved.
 */
export async function previewReplan(input: {
  projectId: ProjectId;
  moves: ReplanMove[];
  /** Master first. */
  sides: SyncSideInput[];
  clock: Clock;
  nativeOs?: NativeOs;
}): Promise<ReplanPreview> {
  const [master] = input.sides;
  if (master?.driveRoot == null)
    throw new DitError('DESTINATION_GONE', 'The master drive must be connected', {});
  const targets = new Set(input.moves.map((m) => foldKey(m.toRelPath)));
  const sources = new Set(input.moves.map((m) => foldKey(m.fromRelPath)));
  if (targets.size !== input.moves.length || [...targets].some((t) => sources.has(t))) {
    throw new DitError(
      'INVALID_INPUT',
      'Re-plan moves must have distinct targets that are not sources',
      {},
    );
  }
  const masterRoot = nodePath.join(master.driveRoot, master.projectRelPath);
  const known = expectedFromHistory(await readHistory(masterRoot));
  const moves: ReplanPreview['moves'] = [];
  let n = 0;
  for (const m of input.moves) {
    const p = nodePath.join(masterRoot, m.fromRelPath);
    const st = await fs.stat(p).catch(() => null);
    if (!st)
      throw new DitError('NOT_FOUND', 'Re-plan source missing on master', { path: m.fromRelPath });
    const hash =
      known.get(foldKey(m.fromRelPath))?.hash ??
      (await hashFileUncached(p, input.nativeOs ? { nativeOs: input.nativeOs } : {})).hash;
    moves.push({ ...m, moveId: `move-${String(++n).padStart(4, '0')}`, hash, sizeBytes: st.size });
  }
  const sides: ReplanSideCheck[] = [];
  for (const s of input.sides) {
    if (s.driveRoot === null) {
      sides.push({ driveId: s.driveId, connected: false, problems: [] });
      continue;
    }
    const root = nodePath.join(s.driveRoot, s.projectRelPath);
    const hist = expectedFromHistory(await readHistory(root));
    const problems: ReplanSideCheck['problems'] = [];
    for (const m of moves) {
      const st = await fs.stat(nodePath.join(root, m.fromRelPath)).catch(() => null);
      const h = hist.get(foldKey(m.fromRelPath))?.hash;
      if (!st) problems.push({ fromRelPath: m.fromRelPath, problem: 'source-missing' });
      else if (st.size !== m.sizeBytes || (h != null && h !== m.hash))
        problems.push({ fromRelPath: m.fromRelPath, problem: 'hash-mismatch' });
      else if (await nameTaken(nodePath.join(root, m.toRelPath)))
        problems.push({ fromRelPath: m.fromRelPath, problem: 'target-exists' });
    }
    sides.push({ driveId: s.driveId, connected: true, problems });
  }
  const resolveProjects = (await walkProjectTree(masterRoot)).files
    .filter((f) => /\.drp$/iu.test(f.relPath))
    .map((f) => f.relPath);
  const proposalId = randomUUID();
  return {
    proposalId,
    projectId: input.projectId,
    createdAtUtc: input.clock.nowUtcIso() as IsoUtc,
    moves,
    sides,
    resolveRelinkWarning: moves.length > 0 ? RESOLVE_RELINK_WARNING : null,
    resolveProjects,
    proposalHash: contentHash(proposalId, moves),
  };
}

/**
 * Executes an approved re-plan: same-volume moves (never a recopy) on the master and every connected
 * replica, registry paths updated, one `in-place` MHL generation with `previousPath` per drive.
 * Disconnected replicas pick the moves up at their next sync (move detection).
 */
export async function executeReplan(input: {
  preview: ReplanPreview;
  token: ApprovalToken | null;
  sides: SyncSideInput[];
  guard: WriteGuard;
  clock: Clock;
  creator: MhlCreator;
  nativeOs?: NativeOs;
}): Promise<
  {
    driveId: DriveId;
    moved: string[];
    failed: { moveId: string; code: string }[];
    pending: boolean;
  }[]
> {
  const approved = assertApproved(replanApprovable(input.preview), input.token);
  const out = [];
  for (const s of input.sides) {
    const check = input.preview.sides.find((c) => c.driveId === s.driveId);
    if (s.driveRoot === null) {
      out.push({ driveId: s.driveId, moved: [], failed: [], pending: true });
      continue;
    }
    const root = nodePath.join(s.driveRoot, s.projectRelPath);
    const blocked = new Set(check?.problems.map((p) => foldKey(p.fromRelPath)) ?? []);
    const hist = expectedFromHistory(await readHistory(root));
    const moved: string[] = [];
    const failed: { moveId: string; code: string }[] = [];
    const entries: MhlEntry[] = [];
    for (const m of input.preview.moves) {
      if (!approved.has(m.moveId)) continue;
      if (check === undefined || blocked.has(foldKey(m.fromRelPath))) {
        failed.push({ moveId: m.moveId, code: 'PLAN_EXPIRED' });
        continue;
      }
      try {
        const from = nodePath.join(root, m.fromRelPath);
        const to = nodePath.join(root, m.toRelPath);
        await moveNoReplace(from, to, input.guard, input.nativeOs);
        recordMove(
          s.registry,
          s.driveId,
          `${s.projectRelPath}/${m.fromRelPath}`,
          `${s.projectRelPath}/${m.toRelPath}`,
        );
        await pruneEmptyDirs(nodePath.dirname(from), root, input.guard);
        const st = await fs.stat(to);
        const inHist = hist.get(foldKey(m.fromRelPath))?.hash === m.hash;
        entries.push({
          relPath: m.toRelPath,
          sizeBytes: st.size,
          mtimeUtc: new Date(st.mtimeMs).toISOString(),
          xxh128: m.hash,
          action: inHist ? 'verified' : 'original',
          hashDateUtc: input.clock.nowUtcIso(),
          ...(inHist
            ? { previousPath: hist.get(foldKey(m.fromRelPath))?.relPath ?? m.fromRelPath }
            : {}),
        });
        moved.push(m.moveId);
      } catch (e) {
        if (!isDitError(e)) throw e;
        failed.push({ moveId: m.moveId, code: e.code });
      }
    }
    if (entries.length > 0) {
      await writeGeneration({
        projectRoot: root,
        entries,
        creator: input.creator,
        process: 'in-place',
        ignore: [],
        nowUtc: input.clock.nowUtcIso(),
        guard: input.guard,
      });
    }
    out.push({ driveId: s.driveId, moved, failed, pending: false });
  }
  return out;
}
