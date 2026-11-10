import type { CardFingerprint } from './card.js';
import type { DeviceKind, FsType } from './device.js';
import type { Brand, CardId, FileHash, IsoUtc, PlanId, ProjectId, SessionId } from './ids.js';
import type { Category, ExcludeReason, FileRole, TimeConfidence, TimeSource } from './media.js';
import type { CameraClock, ProjectSettings } from './project.js';
import type { ClassificationFlag, MediaGroupKind, ScanIssue } from './scan.js';
import type { DayAssignment, GpsCalibration, TimeResult } from './time.js';

/** sha256 of the canonical plan JSON (64 lowercase hex chars). The user approves exactly this value (G10). */
export type PlanHash = Brand<string, 'PlanHash'>;

export type CopyMode = 'auto' | 'parallel' | 'cascade';
export type SourceKind = 'card' | 'folder';

/**
 * What happens to one file of a source:
 * - `copy`: new content, written to every destination that lacks it;
 * - `conflict`: copied, but the planned name is taken by different content on a destination → `_1` suffix (G2);
 * - `already-present`: identical content already on every destination (registry or content match);
 * - `duplicate`: same content as another file of this plan (dual-slot backup, clone card) — copied once;
 * - `excluded`: skipped with a reason (junk, proxy, user, other project…);
 * - `inbox`: no usable day yet; blocks approval until the user decides (spec "Fișiere în afara proiectului").
 */
export type PlanItemAction =
  'copy' | 'conflict' | 'already-present' | 'duplicate' | 'excluded' | 'inbox';

/** Classifier reasons plus `other-project` (inbox items handed to another project are not copied here). */
export type PlanExcludeReason = ExcludeReason | 'other-project';

export interface PlanSource {
  sourceId: string;
  kind: SourceKind;
  root: string;
  label: string | null;
  cardId: CardId | null;
  generation: number | null;
  fingerprint: CardFingerprint | null;
  /** xxh128 over sorted `relPath\tsize\tmtimeMs\n` lines of every scanned file (revalidated before start). */
  listingHash: string;
  fileCount: number;
  totalBytes: number;
  /** The source carries `_DIT/drive.json` or every file is already registered: "looks like an archive drive". */
  looksLikeArchive: boolean;
  /** Every included file of this source duplicates another source of the plan (clone card). */
  cloneOf: string | null;
  scanIssues: ScanIssue[];
  skippedOs: string[];
}

export type ProjectFolderState =
  | 'new' // folder does not exist yet
  | 'existing' // folder made by the app for this project (`_DIT/project.json` with this project id)
  | 'adopted'; // folder exists without our project.json (made manually): files matched, nothing moved

export interface WriteTestResult {
  ok: boolean;
  error: string | null;
  atUtc: IsoUtc;
}

export interface PlanDestination {
  destinationId: string; // drive id from `_DIT/drive.json`
  root: string;
  fsType: FsType;
  deviceKind: DeviceKind;
  freeBytes: number;
  readOnly: boolean;
  isNetwork: boolean;
  physicalDiskKey: string | null;
  cloudSyncFolder: string | null;
  isSourceVolume: boolean;
  /** Project folder relative to `root` ('/', NFC). */
  projectFolder: string;
  projectFolderState: ProjectFolderState;
  /** null when the write test was not run (blocked destination, or disabled). */
  writeTest: WriteTestResult | null;
}

export type PlanTargetState = 'new' | 'existing' | 'conflict';

export interface PlanTarget {
  destinationId: string;
  /** Relative to the destination root ('/', NFC). For `existing` it is where the identical file already is. */
  relPath: string;
  state: PlanTargetState;
  presentVia: 'registry' | 'content' | null;
  /** `conflict`: the taken path that forced the suffix. */
  conflictWith: string | null;
  /** `existing` found by content but unknown to the registry ("registru pierdut"): registered, not copied. */
  registerOnApply: boolean;
}

export type InboxReason =
  | 'no-date' // no usable capture time
  | 'implausible-date' // camera reset, before 2005, far outside the project
  | 'ambiguous-day' // UTC vs wall-clock reading of a video falls on two different days
  | 'pre-start' // before the project start: proposed `Day 00 - <date>` (D5)
  | 'after-end'; // after the optional project end date

export type PlanPlacement =
  | { kind: 'day'; isoDate: string }
  | { kind: 'unsorted' }
  | { kind: 'other-project'; projectId: ProjectId };

export interface PlanInboxState {
  reason: InboxReason;
  /** `pre-start`: the proposed Day 00 folder, accepted with one click. */
  proposedDay: DayAssignment | null;
  resolved: boolean;
}

export interface PlanItem {
  /** `${sourceId}:${relPath}` — stable across re-plans. */
  itemId: string;
  sourceId: string;
  relPath: string;
  sourceAbsPath: string;
  name: string;
  sizeBytes: number;
  mtimeMs: number;
  category: Category;
  role: FileRole;
  flags: ClassificationFlag[];
  /** `${sourceId}:${primary relPath}`; null for files excluded by the classifier (never grouped). */
  groupId: string | null;
  groupKind: MediaGroupKind | null;
  groupPrimary: boolean;
  action: PlanItemAction;
  /** Machine-readable reason, e.g. `registry-match`, `content-match`, `dual-slot-duplicate`, `name-collision`. */
  reason: string | null;
  excludeReason: PlanExcludeReason | null;
  duplicateOf: string | null;
  cameraKey: string;
  cameraLabel: string;
  cameraSerial: string | null;
  /** Raw time as read from the metadata (stored unmodified in the registry). */
  originalTime: string | null;
  /** Capture time of the item (sidecars and group members carry their primary's). */
  time: TimeResult | null;
  day: DayAssignment | null;
  placement: 'auto' | 'user-day' | 'proposal' | 'unsorted' | 'other-project' | null;
  inbox: PlanInboxState | null;
  /**
   * Planned file name and path relative to the project folder (e.g. `Photos/Day 01 - 02.11.2026/…`), before
   * per-destination collision suffixes; `targets` hold the exact path on each destination.
   */
  targetName: string | null;
  targetRelPath: string | null;
  targets: PlanTarget[];
  thumbnailId: string | null;
  /** Full xxh128 when it was computed during planning (doubt, duplicates, strict mode). */
  hash: FileHash | null;
  notes: string[];
}

export interface PlanCount {
  files: number;
  bytes: number;
}

export interface PlanTreeEntry {
  destinationId: string;
  /** Folder relative to the destination root; counts include every sub-folder. */
  path: string;
  files: number;
  bytes: number;
  newFiles: number;
  newBytes: number;
}

export interface PlanDiff {
  destinationId: string;
  new: PlanCount;
  existing: PlanCount;
  conflicts: PlanCount;
}

export interface PlanSpace {
  destinationId: string;
  /** Bytes of new files only. */
  neededBytes: number;
  /** max(2 % of needed, 2 GiB) when something is written, else 0. */
  marginBytes: number;
  requiredBytes: number;
  freeBytes: number;
  sufficient: boolean;
}

export type PlanIssueSeverity = 'info' | 'warning' | 'blocking';

export type PlanIssueCode =
  | 'no-destinations'
  | 'no-sources'
  | 'duplicate-destination'
  | 'destination-is-source'
  | 'destination-read-only'
  | 'write-test-failed'
  | 'insufficient-space'
  | 'fs-file-too-large'
  | 'inbox-unresolved'
  | 'fs-compat-ntfs'
  | 'fs-compat-apple'
  | 'same-physical-disk'
  | 'too-few-copies'
  | 'cloud-sync-folder'
  | 'network-destination'
  | 'long-path'
  | 'archive-drive-source'
  | 'clone-card'
  | 'scan-errors'
  | 'possibly-corrupt'
  | 'low-confidence-time'
  | 'burst-sequence'
  | 'structured-clip'
  | 'camera-labels-renamed'
  | 'gps-calibration'
  | 'name-conflicts'
  | 'source-read-errors'
  | 'registry-file-missing'
  | 'destination-copy-differs'
  | 'sanitized-names'
  | 'project-folder-adopted'
  | 'project-folder-renamed'
  | 'project-folder-collision';

export interface PlanIssue {
  code: PlanIssueCode;
  severity: PlanIssueSeverity;
  message: string;
  sourceId: string | null;
  destinationId: string | null;
  itemIds: string[];
}

/** G6: total = copy + conflict + alreadyPresent + duplicate + inbox + excluded. */
export interface PlanAccounting {
  /** null = all sources together. */
  sourceId: string | null;
  total: number;
  copy: number;
  conflict: number;
  alreadyPresent: number;
  duplicate: number;
  inbox: number;
  excluded: number;
  excludedByReason: Record<PlanExcludeReason, number>;
  bytesToCopy: number;
  closes: boolean;
}

export interface PlanCamera {
  cameraKey: string;
  make: string | null;
  model: string | null;
  serial: string | null;
  label: string;
  labelSource: 'table' | 'auto' | 'user' | 'fallback';
  /** Clock used for this camera (user/project, or automatic GPS calibration). */
  clock: CameraClock | null;
  gps: GpsCalibration | null;
  itemCount: number;
}

export interface PlanCalibrationSample {
  itemId: string;
  relPath: string;
  local: string | null;
  utc: IsoUtc | null;
  source: TimeSource | null;
  confidence: TimeConfidence;
  thumbnailId: string | null;
}

/** "Acest clip apare la 22:14, 5 noiembrie — corect?" — a few samples per camera for one-time correction. */
export interface PlanCalibration {
  cameraKey: string;
  label: string;
  clock: CameraClock | null;
  samples: PlanCalibrationSample[];
}

/** Existing project folder found on a destination (adoption: scanned and matched, nothing moved). */
export interface PlanAdoption {
  destinationId: string;
  folderRelPath: string;
  state: ProjectFolderState;
  projectJsonFound: boolean;
  existingFiles: number;
  matchedFiles: number;
  /** Existing files no source item matched (first 50, left untouched). */
  unmatchedExisting: string[];
  unmatchedTotal: number;
  proposal: string[];
}

export interface PlanEstimate {
  seconds: number;
  files: number;
  bytesToRead: number;
  bytesToWrite: number;
}

export type PlanEditTarget = { itemIds: string[] } | { groupId: string };

export type PlanEdit =
  | { kind: 'move-to-day'; target: PlanEditTarget; isoDate: string }
  | { kind: 'set-camera-label'; cameraKey: string; label: string }
  | { kind: 'exclude'; target: PlanEditTarget }
  | { kind: 'include'; target: PlanEditTarget }
  | {
      kind: 'inbox-assign';
      target: PlanEditTarget;
      to:
        | { kind: 'day'; isoDate: string }
        | { kind: 'unsorted' }
        | { kind: 'other-project'; projectId: ProjectId }
        | { kind: 'accept-proposal' };
    }
  | {
      kind: 'set-camera-clock';
      cameraKey: string;
      offsetMinutes: number;
      source: 'user' | 'reference-photo';
    };

export interface SourceFacts {
  sourceId: string;
  listingHash: string;
  fileCount: number;
  totalBytes: number;
}

export interface PlanApproval {
  approvedAtUtc: IsoUtc;
  planHash: PlanHash;
}

export interface Plan {
  schema: 1;
  planId: PlanId;
  /** Increments with every edit; each revision has its own hash. */
  revision: number;
  planHash: PlanHash;
  createdAtUtc: IsoUtc;
  sessionId: SessionId;
  mode: CopyMode;
  strict: boolean;
  /** Effective project settings (camera clock corrections included). */
  project: ProjectSettings;
  sources: PlanSource[];
  destinations: PlanDestination[];
  items: PlanItem[];
  tree: PlanTreeEntry[];
  diff: PlanDiff[];
  /** Item ids flagged for the inbox (resolved or not). */
  inbox: string[];
  exclusions: { itemId: string; relPath: string; reason: PlanExcludeReason }[];
  cameras: PlanCamera[];
  calibration: PlanCalibration[];
  space: PlanSpace[];
  adoption: PlanAdoption[];
  /** Distinct physical drives that receive a copy (two volumes of one disk count once). */
  physicalCopies: number;
  warnings: PlanIssue[];
  blockers: PlanIssue[];
  accounting: { total: PlanAccounting; bySource: PlanAccounting[] };
  estimate: PlanEstimate;
  approvable: boolean;
  edits: PlanEdit[];
  /** null until approved; an approved plan is frozen (read-only) and identified by its hash. */
  approval: PlanApproval | null;
}

export interface FrozenPlan extends Plan {
  approval: PlanApproval;
}

export type PlanExpiryCode =
  | 'source-missing'
  | 'source-changed'
  | 'destination-missing'
  | 'destination-added'
  | 'destination-changed'
  | 'destination-read-only'
  | 'insufficient-space';

export interface PlanExpiryReason {
  code: PlanExpiryCode;
  sourceId: string | null;
  destinationId: string | null;
  message: string;
}

export type PlanRevalidation =
  { status: 'ok' } | { status: 'expired'; reasons: PlanExpiryReason[] };
