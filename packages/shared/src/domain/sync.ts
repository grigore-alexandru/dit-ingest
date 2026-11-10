import type { DriveId, FileHash, IsoUtc, ProjectId } from './ids.js';
import type { ReplicaRole } from './registry.js';
import type { ReplicaStatus } from './status.js';

// ---------------------------------------------------------------------------------------------
// Verification (levels 4–5 of the spec, health check)
// ---------------------------------------------------------------------------------------------

/** manifest = re-read vs registry + MHL; cold = same after eject/remount; paranoid = source re-read; strict = full card rehash; scrub = periodic drive health check. */
export type VerifyMode = 'manifest' | 'cold' | 'paranoid' | 'strict' | 'scrub';

/**
 * mismatch: content hash differs; missing: recorded but absent; extra: present but never recorded;
 * unreadable: read error; record-conflict: registry and MHL disagree on the expected hash.
 */
export type VerifyIssueKind = 'mismatch' | 'missing' | 'extra' | 'unreadable' | 'record-conflict';

export interface VerifyIssue {
  kind: VerifyIssueKind;
  /** Relative to the verified root ('/' separators, as found on disk or as recorded). */
  relPath: string;
  expected: FileHash | null;
  actual: FileHash | null;
  detail: string | null;
}

export interface VerifyResult {
  mode: VerifyMode;
  driveId: DriveId | null;
  startedAtUtc: IsoUtc;
  finishedAtUtc: IsoUtc;
  filesExpected: number;
  filesChecked: number;
  filesOk: number;
  bytesChecked: number;
  issues: VerifyIssue[];
  /** Files whose re-read may have come from the OS cache (no-cache unavailable): only a cold verify proves them. */
  cachedReads: string[];
  /** True only when there is no issue at all. */
  passed: boolean;
}

export interface HealthCheckResult extends VerifyResult {
  /** UTC calendar date (YYYY-MM-DD) of the next reminder (default 90 days, allowed 90–180). */
  nextReminderDate: string;
}

export interface HealthCheckProgress {
  filesDone: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
  currentRelPath: string | null;
}

/** One auto-repair proposal: the copy on `bad` is corrupt or missing, `good` holds an intact (re-hashed) copy. */
export interface RepairItem {
  itemId: string;
  hash: FileHash;
  sizeBytes: number;
  /** Paths are relative to the drive root. `actualHash` null = missing. */
  bad: { driveId: DriveId; relPath: string; actualHash: FileHash | null };
  good: { driveId: DriveId; relPath: string };
}

export interface RepairProposal {
  proposalId: string;
  createdAtUtc: IsoUtc;
  items: RepairItem[];
  /** Bad copies for which no intact copy was found (nothing can be proposed). */
  unrepairable: { driveId: DriveId; relPath: string; hash: FileHash }[];
  proposalHash: string;
}

// ---------------------------------------------------------------------------------------------
// Sync SSD ↔ HDD
// ---------------------------------------------------------------------------------------------

export type SyncActionKind =
  | 'copy-new'
  | 'move'
  | 'rename-project'
  | 'copy-modified'
  | 'conflict'
  | 'delete'
  | 'restore-missing'
  | 'restore-corrupt';

/** A file as observed when the proposal was built; execution re-checks it (stale → expired). */
export interface FileObservation {
  relPath: string;
  hash: FileHash;
  sizeBytes: number;
  mtimeMs: number;
}

export interface SyncAction {
  actionId: string;
  kind: SyncActionKind;
  /** Drive holding the change or the healthy content. */
  fromDriveId: DriveId;
  /** Drive modified by the action. */
  toDriveId: DriveId;
  /**
   * Project-relative path the action produces on `toDriveId` (delete: the file quarantined there;
   * rename-project: the new project folder path relative to the drive root).
   */
  relPath: string;
  /** move: old project-relative path on `toDriveId`; rename-project: old folder path relative to the drive root. */
  previousRelPath: string | null;
  source: FileObservation | null;
  target: FileObservation | null;
  /** Needs an explicit user decision (deletes, restores, conflicts, changes flowing into the master). */
  requiresApproval: boolean;
  reason: string;
}

export type SyncPendingReason = 'master-not-connected' | 'replica-not-connected';

export interface SyncDeferred {
  driveId: DriveId;
  relPath: string;
  reason: 'growing' | 'unreadable';
  detail: string | null;
}

export interface SyncExcluded {
  driveId: DriveId;
  relPath: string;
  pattern: string;
}

export interface ReplicaState {
  projectId: ProjectId;
  driveId: DriveId;
  role: ReplicaRole;
  status: ReplicaStatus;
  connected: boolean;
  /** Project folder relative to the drive root; null when not found. */
  projectRelPath: string | null;
  lastSyncAtUtc: IsoUtc | null;
  pendingActions: number;
}

export interface SyncProposal {
  proposalId: string;
  projectId: ProjectId;
  createdAtUtc: IsoUtc;
  masterDriveId: DriveId;
  replicaDriveId: DriveId;
  /** pending = a drive is not connected (banner until it is); in-sync = nothing to do. */
  state: 'ready' | 'pending' | 'in-sync';
  pendingReason: SyncPendingReason | null;
  actions: SyncAction[];
  deferred: SyncDeferred[];
  excluded: SyncExcluded[];
  replica: ReplicaState;
  baseSyncedAtUtc: IsoUtc | null;
  /** sha256 over the proposal id and its actions; approvals are bound to it. */
  proposalHash: string;
}

/** Explicit user approval of a subset of a proposal's actions (sync, repair, re-plan, purge, migration). */
export interface ApprovalToken {
  proposalId: string;
  proposalHash: string;
  actionIds: string[];
  approvedAtUtc: IsoUtc;
}

export type SyncActionOutcome = 'done' | 'failed' | 'deferred' | 'expired' | 'not-approved';

export interface SyncActionResult {
  actionId: string;
  outcome: SyncActionOutcome;
  code: string | null;
  detail: string | null;
  /** Project-relative path actually written (a collision suffix may apply). */
  finalRelPath: string | null;
}

export interface SyncResult {
  proposalId: string;
  results: SyncActionResult[];
  replica: ReplicaState;
  mhlGenerations: { driveId: DriveId; fileName: string }[];
}

// ---------------------------------------------------------------------------------------------
// Quarantine (G3: the only way anything is deleted)
// ---------------------------------------------------------------------------------------------

export type QuarantineReason = 'deleted-on-master' | 'repair-bad-copy' | 'migration-free';

export interface QuarantineEntry {
  entryId: string;
  driveId: DriveId;
  projectId: ProjectId | null;
  /** Relative to the drive root. */
  originalRelPath: string;
  /** Relative to the drive root: `_DIT/Quarantine/<YYYY-MM-DD>/<originalRelPath>` (collision-suffixed). */
  quarantineRelPath: string;
  hash: FileHash | null;
  sizeBytes: number;
  reason: QuarantineReason;
  quarantinedAtUtc: IsoUtc;
  retentionDays: number;
  purgeAfterUtc: IsoUtc;
  /** Id of the approved proposal that sent the file here. */
  approvalRef: string;
  purgedAtUtc: IsoUtc | null;
}

// ---------------------------------------------------------------------------------------------
// Re-plan (time-zone fix after copy): moves on the same volume, propagated to replicas
// ---------------------------------------------------------------------------------------------

export interface ReplanMove {
  /** Project-relative. */
  fromRelPath: string;
  toRelPath: string;
}

export interface ReplanSideCheck {
  driveId: DriveId;
  connected: boolean;
  /** Moves that cannot run on this drive (source missing, target taken, …). */
  problems: {
    fromRelPath: string;
    problem: 'source-missing' | 'target-exists' | 'hash-mismatch';
  }[];
}

export interface ReplanPreview {
  proposalId: string;
  projectId: ProjectId;
  createdAtUtc: IsoUtc;
  moves: (ReplanMove & { moveId: string; hash: FileHash; sizeBytes: number })[];
  sides: ReplanSideCheck[];
  /** Always set when there are moves: an existing DaVinci Resolve project will need relink. */
  resolveRelinkWarning: string | null;
  /** `.drp` files found in the project (most likely to need relink). */
  resolveProjects: string[];
  proposalHash: string;
}
