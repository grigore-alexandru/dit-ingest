import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type {
  ApprovalToken,
  DriveId,
  FileHash,
  FileObservation,
  IsoUtc,
  SyncAction,
  SyncActionResult,
  SyncResult,
  WriteGuard,
} from '@dit/shared';
import type { Clock } from '../clock/index.js';
import { DitError, isDitError } from '../errors/index.js';
import type { MhlCreator } from '../mhl/index.js';
import { foldKey, splitExt, joinExt } from '../naming/index.js';
import type { NativeOs } from '../platform/ffi/index.js';
import type { Catalog } from '../registry/index.js';
import { assertApproved } from './approval.js';
import { diffThreeWay, replicaStatusOf } from './diff.js';
import {
  freePath,
  moveNoReplace,
  pruneEmptyDirs,
  type CopyItem,
  type RunCopy,
  type VerifiedRecord,
} from './fs-ops.js';
import { syncApprovable, type PreparedSync } from './propose.js';
import { quarantineFile } from './quarantine.js';
import {
  appendProjectGeneration,
  recordMove,
  recordPrefixMove,
  recordQuarantined,
  recordVerifiedCopy,
} from './records.js';
import {
  knownFromSnapshot,
  readBase,
  scanSide,
  writeBase,
  type KnownFile,
  type SyncSideInput,
} from './state.js';

function need<T>(v: T | null | undefined): T {
  if (v == null) throw new DitError('INTERNAL', 'Malformed sync action', {});
  return v;
}

export const VERSIONS_DIR = '_DIT/Versions';

export interface ExecuteSyncDeps {
  master: SyncSideInput;
  replica: SyncSideInput;
  runCopy: RunCopy;
  guard: WriteGuard;
  clock: Clock;
  sessionId: string;
  creator: MhlCreator;
  nativeOs?: NativeOs;
  catalog?: Catalog;
  retentionDays?: number;
}

interface Side {
  input: SyncSideInput;
  root: string;
  projectRel: string;
  known: Map<string, KnownFile>;
  received: boolean;
}

const abs = (s: Side, rel: string): string => nodePath.join(s.root, s.projectRel, rel);
const driveRel = (s: Side, rel: string): string => `${s.projectRel}/${rel}`;

async function unchanged(path: string, o: FileObservation | null): Promise<boolean> {
  const st = await fs.stat(path).catch(() => null);
  if (o === null) return st === null;
  return st !== null && st.size === o.sizeBytes && st.mtimeMs === o.mtimeMs;
}

function conflictName(relPath: string, driveId: DriveId): string {
  const dir = nodePath.posix.dirname(relPath);
  const { stem, ext } = splitExt(nodePath.posix.basename(relPath));
  const name = joinExt(`${stem}_conflict-${driveId.slice(0, 8)}`, ext);
  return dir === '.' ? name : `${dir}/${name}`;
}

/**
 * Executes the approved actions of a sync proposal. Every action is re-checked against what was observed
 * (changed → expired); copies go through the verified copy engine; deletions only into quarantine;
 * modified files keep the old version in `_DIT/Versions`. Afterwards the base snapshot and both MHL
 * histories are updated and the replica status recomputed.
 */
export async function executeSync(
  prep: PreparedSync,
  token: ApprovalToken | null,
  deps: ExecuteSyncDeps,
): Promise<SyncResult> {
  const { proposal } = prep;
  const approved = assertApproved(syncApprovable(proposal), token);
  if (
    deps.master.driveId !== proposal.masterDriveId ||
    deps.replica.driveId !== proposal.replicaDriveId
  ) {
    throw new DitError('INVALID_INPUT', 'Sides do not match the proposal', {
      proposalId: proposal.proposalId,
    });
  }
  if (deps.master.driveRoot === null || deps.replica.driveRoot === null || prep.scans === null) {
    throw new DitError('DESTINATION_GONE', 'Both drives must be connected to sync', {
      proposalId: proposal.proposalId,
    });
  }
  const knownOf = (scan: NonNullable<PreparedSync['scans']>['master']): Map<string, KnownFile> =>
    new Map(
      [...scan.files].map(([k, f]) => [
        k,
        { hash: f.hash, sizeBytes: f.sizeBytes, mtimeMs: f.mtimeMs },
      ]),
    );
  const M: Side = {
    input: deps.master,
    root: deps.master.driveRoot,
    projectRel: prep.masterProjectRelPath,
    known: knownOf(prep.scans.master),
    received: false,
  };
  const R: Side = {
    input: deps.replica,
    root: deps.replica.driveRoot,
    projectRel: prep.replicaProjectRelPath,
    known: knownOf(prep.scans.replica),
    received: false,
  };
  const R0rel = proposal.replica.projectRelPath ?? prep.replicaProjectRelPath;
  R.projectRel = R0rel;
  const side = (id: DriveId): Side => (id === M.input.driveId ? M : R);
  const results: SyncActionResult[] = [];
  const result = (
    a: SyncAction,
    outcome: SyncActionResult['outcome'],
    code: string | null = null,
    detail: string | null = null,
    finalRelPath: string | null = null,
  ): void => {
    results.push({ actionId: a.actionId, outcome, code, detail, finalRelPath });
  };
  const fail = (a: SyncAction, e: unknown): void => {
    if (!isDitError(e)) throw e;
    result(a, e.code === 'SOURCE_CHANGED' ? 'expired' : 'failed', e.code, e.message);
  };
  const os = deps.nativeOs;
  const ref = proposal.proposalId;

  // 1. Project folder rename (replica found by UUID under another name).
  for (const a of proposal.actions) {
    if (a.kind !== 'rename-project') continue;
    if (!approved.has(a.actionId) || a.previousRelPath === null) {
      result(a, 'not-approved');
      continue;
    }
    try {
      await moveNoReplace(
        nodePath.join(R.root, a.previousRelPath),
        nodePath.join(R.root, a.relPath),
        deps.guard,
        os,
      );
      recordPrefixMove(R.input.registry, R.input.driveId, a.previousRelPath, a.relPath);
      R.projectRel = a.relPath;
      result(a, 'done', null, null, a.relPath);
    } catch (e) {
      fail(a, e);
    }
  }
  if (!(await fs.stat(nodePath.join(R.root, R.projectRel)).catch(() => null)))
    R.projectRel = prep.replicaProjectRelPath;

  // 2. In-place actions; copies collected per direction.
  interface Pending {
    action: SyncAction;
    item: CopyItem;
    to: Side;
    from: Side;
    onFail?: () => Promise<void>;
  }
  const copies: Pending[] = [];
  const queueCopy = (
    a: SyncAction,
    from: Side,
    to: Side,
    srcRel: string,
    dstRel: string,
    o: FileObservation,
    onFail?: () => Promise<void>,
    suffix = '',
  ): void => {
    copies.push({
      action: a,
      from,
      to,
      ...(onFail ? { onFail } : {}),
      item: {
        itemId: a.actionId + suffix,
        sourceAbsPath: abs(from, srcRel),
        sourceRelPath: srcRel,
        sizeBytes: o.sizeBytes,
        mtimeMs: o.mtimeMs,
        targets: [
          {
            destinationId: to.input.driveId,
            destRoot: nodePath.join(to.root, to.projectRel),
            relPath: dstRel,
          },
        ],
      },
    });
  };
  const today = deps.clock.nowUtcIso().slice(0, 10);

  for (const a of proposal.actions) {
    if (a.kind === 'rename-project') continue;
    if (!approved.has(a.actionId)) {
      result(a, 'not-approved');
      continue;
    }
    const from = side(a.fromDriveId);
    const to = side(a.toDriveId);
    try {
      const srcOk = a.source === null || (await unchanged(abs(from, a.source.relPath), a.source));
      const tgtPath =
        a.kind === 'move' ? (a.previousRelPath ?? a.relPath) : (a.target?.relPath ?? a.relPath);
      const tgtOk = await unchanged(abs(to, tgtPath), a.target);
      if (!srcOk || !tgtOk) {
        result(a, 'expired', 'PLAN_EXPIRED', 'file changed since the proposal');
        continue;
      }
      switch (a.kind) {
        case 'move': {
          const old = a.previousRelPath ?? a.relPath;
          await moveNoReplace(abs(to, old), abs(to, a.relPath), deps.guard, os);
          recordMove(
            to.input.registry,
            to.input.driveId,
            driveRel(to, old),
            driveRel(to, a.relPath),
          );
          await pruneEmptyDirs(
            nodePath.dirname(abs(to, old)),
            nodePath.join(to.root, to.projectRel),
            deps.guard,
          );
          const k = to.known.get(foldKey(old));
          if (k) to.known.set(foldKey(a.relPath), { ...k });
          result(a, 'done', null, null, a.relPath);
          break;
        }
        case 'delete': {
          const t = need(a.target);
          const q = await quarantineFile({
            driveRoot: to.root,
            driveId: to.input.driveId,
            driveRelPath: driveRel(to, t.relPath),
            hash: t.hash,
            sizeBytes: t.sizeBytes,
            reason: 'deleted-on-master',
            projectId: prep.projectId,
            approvalRef: ref,
            guard: deps.guard,
            clock: deps.clock,
            ...(deps.retentionDays === undefined ? {} : { retentionDays: deps.retentionDays }),
            ...(os ? { nativeOs: os } : {}),
          });
          recordQuarantined(
            to.input.registry,
            to.input.driveId,
            driveRel(to, t.relPath),
            q.quarantineRelPath,
          );
          result(a, 'done', null, null, q.quarantineRelPath);
          break;
        }
        case 'copy-new':
        case 'restore-missing':
          queueCopy(a, from, to, need(a.source).relPath, a.relPath, need(a.source));
          break;
        case 'copy-modified': {
          const t = need(a.target);
          const versionAbs = await freePath(
            nodePath.join(to.root, to.projectRel, VERSIONS_DIR, today, t.relPath),
          );
          await moveNoReplace(abs(to, t.relPath), versionAbs, deps.guard, os);
          const vRel = nodePath
            .relative(nodePath.join(to.root, to.projectRel), versionAbs)
            .split(nodePath.sep)
            .join('/');
          recordMove(
            to.input.registry,
            to.input.driveId,
            driveRel(to, t.relPath),
            driveRel(to, vRel),
          );
          queueCopy(a, from, to, need(a.source).relPath, t.relPath, need(a.source), async () => {
            await moveNoReplace(versionAbs, abs(to, t.relPath), deps.guard, os);
            recordMove(
              to.input.registry,
              to.input.driveId,
              driveRel(to, vRel),
              driveRel(to, t.relPath),
            );
          });
          break;
        }
        case 'restore-corrupt': {
          const t = need(a.target);
          const q = await quarantineFile({
            driveRoot: to.root,
            driveId: to.input.driveId,
            driveRelPath: driveRel(to, t.relPath),
            hash: t.hash,
            sizeBytes: t.sizeBytes,
            reason: 'repair-bad-copy',
            projectId: prep.projectId,
            approvalRef: ref,
            guard: deps.guard,
            clock: deps.clock,
            ...(os ? { nativeOs: os } : {}),
          });
          recordQuarantined(
            to.input.registry,
            to.input.driveId,
            driveRel(to, t.relPath),
            q.quarantineRelPath,
          );
          queueCopy(a, from, to, need(a.source).relPath, t.relPath, need(a.source));
          break;
        }
        case 'conflict': {
          // Keep both: the replica's version is renamed aside and exchanged; the master's version stays at the path.
          if (a.source && a.target) {
            const cRel = conflictName(a.target.relPath, to.input.driveId);
            const cAbs = await freePath(abs(to, cRel));
            const cRelFree = nodePath
              .relative(nodePath.join(to.root, to.projectRel), cAbs)
              .split(nodePath.sep)
              .join('/');
            await moveNoReplace(abs(to, a.target.relPath), cAbs, deps.guard, os);
            recordMove(
              to.input.registry,
              to.input.driveId,
              driveRel(to, a.target.relPath),
              driveRel(to, cRelFree),
            );
            const k = to.known.get(foldKey(a.target.relPath));
            if (k) to.known.set(foldKey(cRelFree), k);
            queueCopy(a, from, to, a.source.relPath, a.target.relPath, a.source, async () => {
              await moveNoReplace(cAbs, abs(to, a.target?.relPath ?? ''), deps.guard, os);
            });
            queueCopy(
              a,
              to,
              from,
              cRelFree,
              cRelFree,
              { ...a.target, relPath: cRelFree },
              undefined,
              ':other',
            );
          } else {
            const survivor = a.source ? from : to;
            const o = need(a.source ?? a.target);
            queueCopy(a, survivor, survivor === from ? to : from, o.relPath, o.relPath, o);
          }
          break;
        }
      }
    } catch (e) {
      fail(a, e);
    }
  }

  // 3. Verified copies (one engine run per direction).
  const done = new Map<
    string,
    { ok: number; fail: string | null; final: string | null; collision: boolean }
  >();
  for (const [from, to] of [
    [M, R],
    [R, M],
  ] as const) {
    const batch = copies.filter((c) => c.from === from && c.to === to);
    if (batch.length === 0) continue;
    const planHash = createHash('sha256')
      .update(JSON.stringify(batch.map((b) => b.item)))
      .digest('hex');
    const run = await deps.runCopy({
      planId: `${proposal.proposalId}:${from.input.driveId}>${to.input.driveId}`,
      planHash,
      sessionId: deps.sessionId,
      items: batch.map((b) => b.item),
      destinations: [
        {
          destinationId: to.input.driveId,
          root: nodePath.join(to.root, to.projectRel),
          physicalDiskKey: to.input.physicalDiskKey,
          deviceKind: to.input.deviceKind,
        },
      ],
      mode: 'auto',
    });
    const verified = new Map<string, VerifiedRecord>(run.verified.map((v) => [v.itemId, v]));
    const failed = new Map(run.failed.map((f) => [f.itemId, f.code]));
    for (const c of batch) {
      const st = done.get(c.action.actionId) ?? {
        ok: 0,
        fail: null,
        final: null,
        collision: false,
      };
      const v = verified.get(c.item.itemId);
      if (
        (v && v.xxh128 === (c.action.source ?? c.action.target)?.hash) ||
        (v && c.item.itemId.endsWith(':other'))
      ) {
        const rec = v;
        recordVerifiedCopy(
          to.input.registry,
          to.input.driveId,
          driveRel(to, rec.relPath),
          rec.xxh128 as FileHash,
          rec.sizeBytes,
          {
            reg: from.input.registry,
            driveId: from.input.driveId,
            rel: driveRel(from, c.item.sourceRelPath),
          },
        );
        const stt = await fs.stat(abs(to, rec.relPath));
        to.known.set(foldKey(rec.relPath), {
          hash: rec.xxh128 as FileHash,
          sizeBytes: stt.size,
          mtimeMs: stt.mtimeMs,
        });
        to.received = true;
        st.ok++;
        if (!c.item.itemId.endsWith(':other')) st.final = rec.relPath;
        st.collision ||= rec.collisionSuffixed;
      } else {
        st.fail = failed.get(c.item.itemId) ?? 'HASH_MISMATCH';
        if (c.onFail) await c.onFail().catch(() => undefined);
      }
      done.set(c.action.actionId, st);
    }
  }
  for (const [actionId, st] of done) {
    const a = need(proposal.actions.find((x) => x.actionId === actionId));
    if (st.fail === null)
      result(a, 'done', null, st.collision ? 'name collision: suffixed' : null, st.final);
    else result(a, st.fail === 'SOURCE_CHANGED' ? 'deferred' : 'failed', st.fail, null);
  }

  // 4. New base snapshot, MHL generations, replica status.
  const now = deps.clock.nowUtcIso() as IsoUtc;
  const rescan = (s: Side) =>
    scanSide({
      projectRoot: nodePath.join(s.root, s.projectRel),
      driveId: s.input.driveId,
      known: s.known,
      exclusions: prep.exclusions,
      deep: false,
      ...(os ? { nativeOs: os } : {}),
    });
  const [mNow, rNow] = [await rescan(M), await rescan(R)];
  const files: Record<'M' | 'R', Record<string, [FileHash, number, number]>> = { M: {}, R: {} };
  for (const k of new Set([
    ...mNow.files.keys(),
    ...rNow.files.keys(),
    ...prep.base.files.keys(),
  ])) {
    const m = mNow.files.get(k);
    const r = rNow.files.get(k);
    if (m?.hash === r?.hash && m && r) {
      files.M[m.relPath] = [m.hash, m.sizeBytes, m.mtimeMs];
      files.R[m.relPath] = [r.hash, r.sizeBytes, r.mtimeMs];
      continue;
    }
    const b = prep.base.files.get(k);
    if (b && (m || r)) {
      // unresolved difference: keep the old base so it is classified the same way next time
      const own = (x: typeof m, s: Side) =>
        x
          ? [x.sizeBytes, x.mtimeMs]
          : [s.known.get(k)?.sizeBytes ?? -1, s.known.get(k)?.mtimeMs ?? -1];
      const [ms, mm] = own(m, M) as [number, number];
      const [rs, rm] = own(r, R) as [number, number];
      files.M[b.relPath] = [b.hash, ms, mm];
      files.R[b.relPath] = [b.hash, rs, rm];
    }
  }
  const dirName = nodePath.posix.basename(M.projectRel);
  writeBase(M.input.registry, {
    v: 1,
    projectId: prep.projectId,
    peerDriveId: R.input.driveId,
    syncedAtUtc: now,
    projectDirName: dirName,
    files: files.M,
  });
  writeBase(R.input.registry, {
    v: 1,
    projectId: prep.projectId,
    peerDriveId: M.input.driveId,
    syncedAtUtc: now,
    projectDirName: dirName,
    files: files.R,
  });

  const mhlGenerations: SyncResult['mhlGenerations'] = [];
  for (const [s, scan] of [
    [M, mNow],
    [R, rNow],
  ] as const) {
    const g = await appendProjectGeneration({
      projectRoot: nodePath.join(s.root, s.projectRel),
      files: [...scan.files.values()],
      received: s.received,
      creator: deps.creator,
      guard: deps.guard,
      clock: deps.clock,
    });
    if (g) mhlGenerations.push({ driveId: s.input.driveId, fileName: g.fileName });
  }

  const after = diffThreeWay({
    masterId: M.input.driveId,
    replicaId: R.input.driveId,
    master: mNow.files,
    replica: rNow.files,
    base: new Map(
      Object.entries(files.M).map(([p, v]) => [foldKey(p), { relPath: p, hash: v[0] }]),
    ),
    masterKnown: knownFromSnapshot(readBase(M.input.registry, prep.projectId, R.input.driveId)),
    replicaKnown: knownFromSnapshot(readBase(R.input.registry, prep.projectId, M.input.driveId)),
    replicaRegistry: new Map(),
    deferred: new Set([...mNow.deferred, ...rNow.deferred].map((d) => foldKey(d.relPath))),
  });
  const status = replicaStatusOf(after, M.input.driveId);
  if (deps.catalog) {
    try {
      deps.catalog.projects.setReplicaStatus(prep.projectId, R.input.driveId, status, now);
    } catch (e) {
      if (!isDitError(e, 'NOT_FOUND')) throw e;
    }
  }
  return {
    proposalId: proposal.proposalId,
    results,
    replica: {
      ...proposal.replica,
      status,
      connected: true,
      projectRelPath: R.projectRel,
      lastSyncAtUtc: now,
      pendingActions: after.length,
    },
    mhlGenerations,
  };
}
