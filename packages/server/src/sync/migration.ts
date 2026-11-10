import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type {
  ApprovalToken,
  DriveId,
  FileHash,
  IsoUtc,
  ProjectId,
  RepairProposal,
  WriteGuard,
} from '@dit/shared';
import type { Clock } from '../clock/index.js';
import { DitError, isDitError } from '../errors/index.js';
import type { MhlCreator } from '../mhl/index.js';
import type { NativeOs } from '../platform/ffi/index.js';
import type { Catalog, DriveRegistry } from '../registry/index.js';
import { matchAny, walkTree } from '../verify/walk.js';
import { assertApproved, contentHash, type Approvable } from './approval.js';
import { exists, type CopyPlanInput, type RunCopy } from './fs-ops.js';
import { quarantineFile } from './quarantine.js';
import { appendProjectGeneration, recordQuarantined, recordVerifiedCopy } from './records.js';
import { exclusionPatterns, writeBase, type SyncExclusions, type SyncSideInput } from './state.js';

const TEMP_AND_NOISE = [
  '.DS_Store',
  '._*',
  '~dit-*.part',
  '.~dit-*.part',
  'Thumbs.db',
  'desktop.ini',
];

export interface MigrationResult {
  proposalId: string;
  proposalHash: string;
  complete: boolean;
  copied: { relPath: string; hash: FileHash; sizeBytes: number }[];
  failed: { relPath: string; code: string }[];
  excluded: string[];
}

export const migrationApprovable = (r: MigrationResult): Approvable => ({
  proposalId: r.proposalId,
  proposalHash: r.proposalHash,
  content: r.copied,
  actionIds: ['keep-as-replica', 'free-old-location'],
});

/**
 * Migration (project moved to another drive): verified copy of the whole project folder, `_DIT` and
 * `ascmhl/` included (the history travels byte-for-byte), then a `transfer` generation on the new copy.
 * The old location is untouched until `finalizeMigration` with an approval.
 */
export async function migrateProject(input: {
  projectId: ProjectId;
  source: SyncSideInput;
  target: SyncSideInput;
  runCopy: RunCopy;
  sessionId: string;
  guard: WriteGuard;
  clock: Clock;
  creator: MhlCreator;
  exclusions?: Partial<SyncExclusions>;
}): Promise<MigrationResult> {
  const { source, target } = input;
  if (source.driveRoot === null || target.driveRoot === null) {
    throw new DitError('DESTINATION_GONE', 'Both drives must be connected', {});
  }
  const srcRoot = nodePath.join(source.driveRoot, source.projectRelPath);
  const dstRoot = nodePath.join(target.driveRoot, target.projectRelPath);
  if (await exists(dstRoot))
    throw new DitError('NAME_COLLISION', 'Target project folder exists', {
      path: target.projectRelPath,
    });
  const patterns = [...TEMP_AND_NOISE, ...exclusionPatterns(input.exclusions)];
  const excluded: string[] = [];
  const walk = await walkTree(srcRoot, {
    skip: (name, rel) => {
      const p = matchAny(name, patterns);
      if (p !== null) excluded.push(rel);
      return p;
    },
  });
  const proposalId = randomUUID();
  const items = walk.files.map((f, i) => ({
    itemId: `mig-${String(i + 1).padStart(6, '0')}`,
    sourceAbsPath: f.absPath,
    sourceRelPath: f.relPath,
    sizeBytes: f.sizeBytes,
    mtimeMs: f.mtimeMs,
    targets: [{ destinationId: target.driveId, destRoot: dstRoot, relPath: f.relPath }],
  }));
  const plan: CopyPlanInput = {
    planId: proposalId,
    planHash: createHash('sha256').update(JSON.stringify(items)).digest('hex'),
    sessionId: input.sessionId,
    items,
    destinations: [
      {
        destinationId: target.driveId,
        root: dstRoot,
        physicalDiskKey: target.physicalDiskKey,
        deviceKind: target.deviceKind,
      },
    ],
    mode: 'auto',
  };
  const run = await input.runCopy(plan);
  const byId = new Map(items.map((i) => [i.itemId, i]));
  const copied: MigrationResult['copied'] = [];
  const finals = [];
  for (const v of run.verified) {
    const it = byId.get(v.itemId);
    if (!it) continue;
    recordVerifiedCopy(
      target.registry,
      target.driveId,
      `${target.projectRelPath}/${v.relPath}`,
      v.xxh128 as FileHash,
      v.sizeBytes,
      {
        reg: source.registry,
        driveId: source.driveId,
        rel: `${source.projectRelPath}/${it.sourceRelPath}`,
      },
    );
    copied.push({ relPath: v.relPath, hash: v.xxh128 as FileHash, sizeBytes: v.sizeBytes });
    const st = await fs.stat(nodePath.join(dstRoot, v.relPath));
    finals.push({
      relPath: v.relPath,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      hash: v.xxh128 as FileHash,
    });
  }
  const failed = run.failed.map((f) => ({
    relPath: byId.get(f.itemId)?.sourceRelPath ?? f.itemId,
    code: f.code,
  }));
  await appendProjectGeneration({
    projectRoot: dstRoot,
    files: finals,
    received: true,
    creator: input.creator,
    guard: input.guard,
    clock: input.clock,
  });
  copied.sort((a, b) => (a.relPath < b.relPath ? -1 : 1));
  return {
    proposalId,
    proposalHash: contentHash(proposalId, copied),
    complete: failed.length === 0 && copied.length === items.length,
    copied,
    failed,
    excluded,
  };
}

/**
 * After a complete migration, with approval: the old location becomes a replica (`keep-as-replica`) or is
 * freed (`free-old-location`: every file goes to quarantine, never deleted directly).
 */
export async function finalizeMigration(input: {
  result: MigrationResult;
  token: ApprovalToken | null;
  projectId: ProjectId;
  oldLocation: SyncSideInput;
  newLocation: SyncSideInput;
  guard: WriteGuard;
  clock: Clock;
  catalog?: Catalog;
  nativeOs?: NativeOs;
}): Promise<{ choice: 'keep-as-replica' | 'free-old-location'; quarantined: number }> {
  const approved = assertApproved(migrationApprovable(input.result), input.token);
  if (!input.result.complete)
    throw new DitError('PLAN_NOT_APPROVABLE', 'Migration is not complete', {});
  const { oldLocation: old, newLocation: neu } = input;
  if (old.driveRoot === null || neu.driveRoot === null)
    throw new DitError('DESTINATION_GONE', 'Both drives must be connected', {});
  for (const f of input.result.copied) {
    const st = await fs
      .stat(nodePath.join(neu.driveRoot, neu.projectRelPath, f.relPath))
      .catch(() => null);
    if (st?.size !== f.sizeBytes)
      throw new DitError('DESTINATION_GONE', 'Migrated copy changed or missing', {
        path: f.relPath,
      });
  }
  const now = input.clock.nowUtcIso() as IsoUtc;
  if (approved.has('free-old-location')) {
    let n = 0;
    for (const f of input.result.copied) {
      const rel = `${old.projectRelPath}/${f.relPath}`;
      try {
        const q = await quarantineFile({
          driveRoot: old.driveRoot,
          driveId: old.driveId,
          driveRelPath: rel,
          hash: f.hash,
          sizeBytes: f.sizeBytes,
          reason: 'migration-free',
          projectId: input.projectId,
          approvalRef: input.result.proposalId,
          guard: input.guard,
          clock: input.clock,
          ...(input.nativeOs ? { nativeOs: input.nativeOs } : {}),
        });
        recordQuarantined(old.registry, old.driveId, rel, q.quarantineRelPath);
        n++;
      } catch (e) {
        if (!isDitError(e, 'NOT_FOUND')) throw e;
      }
    }
    return { choice: 'free-old-location', quarantined: n };
  }
  const files = Object.fromEntries(
    input.result.copied.map((f) => [
      f.relPath,
      [f.hash, f.sizeBytes, -1] as [FileHash, number, number],
    ]),
  );
  const dirName = nodePath.posix.basename(neu.projectRelPath);
  writeBase(neu.registry, {
    v: 1,
    projectId: input.projectId,
    peerDriveId: old.driveId,
    syncedAtUtc: now,
    projectDirName: dirName,
    files,
  });
  writeBase(old.registry, {
    v: 1,
    projectId: input.projectId,
    peerDriveId: neu.driveId,
    syncedAtUtc: now,
    projectDirName: dirName,
    files,
  });
  input.catalog?.projects.saveReplica({
    projectId: input.projectId,
    driveId: neu.driveId,
    relPath: neu.projectRelPath,
    role: 'master',
    status: 'in-sync',
    lastSyncAt: now,
  });
  input.catalog?.projects.saveReplica({
    projectId: input.projectId,
    driveId: old.driveId,
    relPath: old.projectRelPath,
    role: 'backup',
    status: 'in-sync',
    lastSyncAt: now,
  });
  return { choice: 'keep-as-replica', quarantined: 0 };
}

export const repairApprovable = (p: RepairProposal): Approvable => ({
  proposalId: p.proposalId,
  proposalHash: p.proposalHash,
  content: p.items,
  actionIds: p.items.map((i) => i.itemId),
});

/**
 * Executes approved auto-repairs: the bad copy goes to quarantine, then a verified copy from the intact
 * replica is written in its place and the registry re-marked Verified.
 */
export async function executeRepairs(input: {
  proposal: RepairProposal;
  token: ApprovalToken | null;
  drives: Map<
    DriveId,
    {
      driveRoot: string;
      registry: DriveRegistry | null;
      physicalDiskKey: string | null;
      deviceKind: string;
    }
  >;
  runCopy: RunCopy;
  sessionId: string;
  guard: WriteGuard;
  clock: Clock;
  nativeOs?: NativeOs;
}): Promise<{ itemId: string; outcome: 'done' | 'failed'; code: string | null }[]> {
  const approved = assertApproved(repairApprovable(input.proposal), input.token);
  const out: { itemId: string; outcome: 'done' | 'failed'; code: string | null }[] = [];
  for (const it of input.proposal.items) {
    if (!approved.has(it.itemId)) continue;
    const bad = input.drives.get(it.bad.driveId);
    const good = input.drives.get(it.good.driveId);
    if (!bad || !good) {
      out.push({ itemId: it.itemId, outcome: 'failed', code: 'DESTINATION_GONE' });
      continue;
    }
    try {
      const badAbs = nodePath.join(bad.driveRoot, it.bad.relPath);
      const st = await fs.stat(badAbs).catch(() => null);
      if (st) {
        await quarantineFile({
          driveRoot: bad.driveRoot,
          driveId: it.bad.driveId,
          driveRelPath: it.bad.relPath,
          hash: it.bad.actualHash,
          sizeBytes: st.size,
          reason: 'repair-bad-copy',
          projectId: null,
          approvalRef: input.proposal.proposalId,
          guard: input.guard,
          clock: input.clock,
          ...(input.nativeOs ? { nativeOs: input.nativeOs } : {}),
        });
      }
      const srcAbs = nodePath.join(good.driveRoot, it.good.relPath);
      const sst = await fs.stat(srcAbs);
      const item = {
        itemId: it.itemId,
        sourceAbsPath: srcAbs,
        sourceRelPath: it.good.relPath,
        sizeBytes: sst.size,
        mtimeMs: sst.mtimeMs,
        targets: [
          { destinationId: it.bad.driveId, destRoot: bad.driveRoot, relPath: it.bad.relPath },
        ],
      };
      const run = await input.runCopy({
        planId: `${input.proposal.proposalId}:${it.itemId}`,
        planHash: createHash('sha256').update(JSON.stringify(item)).digest('hex'),
        sessionId: input.sessionId,
        items: [item],
        destinations: [
          {
            destinationId: it.bad.driveId,
            root: bad.driveRoot,
            physicalDiskKey: bad.physicalDiskKey,
            deviceKind: bad.deviceKind,
          },
        ],
        mode: 'auto',
      });
      const v = run.verified.find((r) => r.itemId === it.itemId);
      if (v?.xxh128 !== it.hash) {
        out.push({
          itemId: it.itemId,
          outcome: 'failed',
          code: run.failed[0]?.code ?? 'HASH_MISMATCH',
        });
        continue;
      }
      const occ = bad.registry?.files.findOccupant(it.bad.driveId, it.bad.relPath);
      if (occ)
        bad.registry?.files.markVerified(occ.file.fileId, it.bad.driveId, v.relPath, v.xxh128);
      out.push({ itemId: it.itemId, outcome: 'done', code: null });
    } catch (e) {
      if (!isDitError(e)) throw e;
      out.push({ itemId: it.itemId, outcome: 'failed', code: e.code });
    }
  }
  return out;
}
