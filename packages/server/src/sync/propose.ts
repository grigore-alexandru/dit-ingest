import { randomUUID } from 'node:crypto';
import nodePath from 'node:path';
import type {
  FileHash,
  IsoUtc,
  ProjectId,
  ReplicaState,
  SyncAction,
  SyncProposal,
} from '@dit/shared';
import type { Clock } from '../clock/index.js';
import { foldKey } from '../naming/index.js';
import type { NativeOs } from '../platform/ffi/index.js';
import { listVerifiedCopies } from '../verify/registry-view.js';
import { contentHash, type Approvable } from './approval.js';
import { diffThreeWay, replicaStatusOf } from './diff.js';
import {
  commonBase,
  exclusionPatterns,
  knownFromSnapshot,
  locateProject,
  readBase,
  scanSide,
  type CommonBase,
  type SideScan,
  type SyncExclusions,
  type SyncSideInput,
} from './state.js';

export interface PreparedSync {
  proposal: SyncProposal;
  projectId: ProjectId;
  /** Project folders (drive-relative) as found when proposing. */
  masterProjectRelPath: string;
  replicaProjectRelPath: string;
  base: CommonBase;
  scans: { master: SideScan; replica: SideScan } | null;
  exclusions: string[];
}

export function syncApprovable(p: SyncProposal): Approvable {
  return {
    proposalId: p.proposalId,
    proposalHash: p.proposalHash,
    content: p.actions,
    actionIds: p.actions.map((a) => a.actionId),
  };
}

/** Actions that can run without an explicit per-item user decision (still under a token). */
export function routineActionIds(p: SyncProposal): string[] {
  return p.actions.filter((a) => !a.requiresApproval).map((a) => a.actionId);
}

export interface ProposeSyncInput {
  projectId: ProjectId;
  master: SyncSideInput;
  replica: SyncSideInput;
  exclusions?: Partial<SyncExclusions>;
  /** Re-hash every file (detects silent corruption); default false (size+mtime vs last sync). */
  deep?: boolean;
  clock: Clock;
  nativeOs?: NativeOs;
}

/** Builds a sync proposal (nothing is written). A missing drive yields a `pending` proposal. */
export async function proposeSync(input: ProposeSyncInput): Promise<PreparedSync> {
  const { master, replica, projectId, clock } = input;
  const exclusions = exclusionPatterns(input.exclusions);
  const mSnap = readBase(master.registry, projectId, replica.driveId);
  const rSnap = readBase(replica.registry, projectId, master.driveId);
  const base = commonBase(mSnap, rSnap);
  const proposalId = randomUUID();
  const replicaState = (
    status: ReplicaState['status'],
    connected: boolean,
    rel: string | null,
    n: number,
  ): ReplicaState => ({
    projectId,
    driveId: replica.driveId,
    role: replica.role,
    status,
    connected,
    projectRelPath: rel,
    lastSyncAtUtc: base.syncedAtUtc,
    pendingActions: n,
  });
  const make = (
    state: SyncProposal['state'],
    actions: SyncAction[],
    rs: ReplicaState,
    extra: Partial<SyncProposal> = {},
  ): SyncProposal => ({
    proposalId,
    projectId,
    createdAtUtc: clock.nowUtcIso() as IsoUtc,
    masterDriveId: master.driveId,
    replicaDriveId: replica.driveId,
    state,
    pendingReason: null,
    actions,
    deferred: [],
    excluded: [],
    replica: rs,
    baseSyncedAtUtc: base.syncedAtUtc,
    proposalHash: contentHash(proposalId, actions),
    ...extra,
  });

  const masterRel =
    master.driveRoot === null
      ? null
      : await locateProject(master.driveRoot, projectId, master.projectRelPath);
  if (master.driveRoot === null || replica.driveRoot === null || masterRel === null) {
    const reason =
      master.driveRoot === null || masterRel === null
        ? 'master-not-connected'
        : 'replica-not-connected';
    return {
      proposal: make(
        'pending',
        [],
        replicaState(
          reason === 'replica-not-connected' ? 'missing' : 'behind',
          replica.driveRoot !== null,
          null,
          0,
        ),
        { pendingReason: reason },
      ),
      projectId,
      masterProjectRelPath: master.projectRelPath,
      replicaProjectRelPath: replica.projectRelPath,
      base,
      scans: null,
      exclusions,
    };
  }
  const found = await locateProject(replica.driveRoot, projectId, replica.projectRelPath);
  const replicaRel = nodePath.posix.join(
    nodePath.posix.dirname(found ?? replica.projectRelPath),
    nodePath.posix.basename(masterRel),
  );
  const scanOf = (
    driveRoot: string,
    rel: string,
    s: SyncSideInput,
    known: ReturnType<typeof knownFromSnapshot>,
  ) =>
    scanSide({
      projectRoot: nodePath.join(driveRoot, rel),
      driveId: s.driveId,
      known,
      exclusions,
      deep: input.deep ?? false,
      ...(input.nativeOs ? { nativeOs: input.nativeOs } : {}),
    });
  const mKnown = knownFromSnapshot(mSnap);
  const rKnown = knownFromSnapshot(rSnap);
  const ms = await scanOf(master.driveRoot, masterRel, master, mKnown);
  const rs =
    found === null
      ? { files: new Map(), excluded: [], deferred: [] }
      : await scanOf(replica.driveRoot, found, replica, rKnown);

  const replicaRegistry = new Map<string, FileHash>();
  if (replica.registry && found !== null) {
    for (const c of listVerifiedCopies(replica.registry, replica.driveId, found)) {
      replicaRegistry.set(foldKey(c.relPath.slice(found.length + 1)), c.hash);
    }
  }
  const deferred = new Set([...ms.deferred, ...rs.deferred].map((x) => foldKey(x.relPath)));
  const actions = diffThreeWay({
    masterId: master.driveId,
    replicaId: replica.driveId,
    master: ms.files,
    replica: rs.files,
    base: base.files,
    masterKnown: mKnown,
    replicaKnown: rKnown,
    replicaRegistry,
    deferred,
  });
  // Project folder renamed on the master: rename the replica's folder (found by project UUID), no recopy.
  if (found !== null && nodePath.posix.basename(found) !== nodePath.posix.basename(masterRel)) {
    actions.unshift({
      actionId: '',
      kind: 'rename-project',
      fromDriveId: master.driveId,
      toDriveId: replica.driveId,
      relPath: replicaRel,
      previousRelPath: found,
      source: null,
      target: null,
      requiresApproval: false,
      reason: 'project folder renamed (recognized by project UUID)',
    });
  }
  actions.forEach((a, i) => (a.actionId = `act-${String(i + 1).padStart(4, '0')}`));
  const status = found === null ? 'missing' : replicaStatusOf(actions, master.driveId);
  return {
    proposal: make(
      actions.length === 0 ? 'in-sync' : 'ready',
      actions,
      replicaState(status, true, found, actions.length),
      {
        deferred: [...ms.deferred, ...rs.deferred],
        excluded: [...ms.excluded, ...rs.excluded],
      },
    ),
    projectId,
    masterProjectRelPath: masterRel,
    replicaProjectRelPath: replicaRel,
    base,
    scans: { master: ms, replica: rs },
    exclusions,
  };
}
