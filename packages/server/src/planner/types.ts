import type {
  CardFingerprint,
  CardId,
  Classification,
  CopyMode,
  DeviceKind,
  FileHash,
  FsType,
  GpsCalibration,
  IsoUtc,
  MediaGroup,
  Plan,
  ProjectFolderState,
  ProjectSettings,
  ScanEntry,
  ScanIssue,
  SessionId,
  SourceKind,
  WriteGuard,
  WriteTestResult,
} from '@dit/shared';
import type { Clock } from '../clock/index.js';
import type { CameraNameTable, MetadataRecord } from '../metadata/index.js';
import type { FolderTemplate } from '../naming/index.js';
import type { CaptureMeta } from '../time/index.js';

/** Destination volume facts (produced by the devices module). */
export interface DestinationInfo {
  destinationId: string; // drive id
  root: string;
  fsType: FsType;
  freeBytes: number;
  readOnly: boolean;
  isNetwork: boolean;
  physicalDiskKey: string | null;
  cloudSyncFolder: string | null;
  isSourceVolume: boolean;
  /** Used for the time estimate and handed to the copy engine; 'unknown' when absent. */
  deviceKind?: DeviceKind;
}

export interface PlanSourceInput {
  sourceId: string; // card id, or a folder-source id
  kind: SourceKind;
  root: string;
  label: string | null;
  cardId: CardId | null;
  generation: number | null;
  fingerprint: CardFingerprint | null;
}

export interface PlanSpeeds {
  /** Bytes/second read from each source (default 150 MB/s). */
  sourceBytesPerSec?: number;
  /** Bytes/second written per destination id (default by device kind). */
  destinationBytesPerSec?: Record<string, number>;
}

export interface BuildPlanInput {
  project: ProjectSettings;
  /** Defaults to the built-in template of `project.template`. */
  template?: FolderTemplate;
  sources: PlanSourceInput[];
  destinations: DestinationInfo[];
  sessionId?: SessionId;
  mode?: CopyMode;
  /** Strict mode: every source file is fully re-hashed and matched by hash only. */
  strict?: boolean;
  /** Write test in `_DIT` on each destination (default true). */
  writeTest?: boolean;
  speeds?: PlanSpeeds;
}

/** A verified copy known to a destination's registry. */
export interface RegistryHit {
  fileId: number;
  hash: FileHash;
  size: number;
  originalName: string;
  cameraSerial: string | null;
  originalTime: string | null;
  relPath: string;
}

/** Read-only view of one destination registry used for matching. */
export interface RegistryView {
  /** Verified copies on this drive with the given size. */
  verifiedBySize(size: number): RegistryHit[];
  /** Verified copies on this drive with the given content hash. */
  verifiedByHash(hash: string): RegistryHit[];
  /** The registry entry holding `relPath` (any path-holding status), if any. */
  occupant(relPath: string): { hash: FileHash; status: string } | null;
  /** Fold keys (NFC + lowercase) of every path held under `folderRelPath`. */
  heldPathKeys(folderRelPath: string): string[];
}

export interface PlannerDeps {
  metadata: { readMetadata(absPaths: readonly string[]): Promise<MetadataRecord[]> };
  /** The registry of a destination drive; null when the drive has none yet. */
  registryFor(destinationId: string): RegistryView | null;
  guard: WriteGuard;
  clock: Clock;
  cameraNames: CameraNameTable;
  platform?: NodeJS.Platform;
  /** Parallel file reads while matching (default 4). */
  readConcurrency?: number;
}

/** Everything the planner learned with I/O. Layout (and every edit) is a pure function of it. */
export interface PlanBasis {
  schema: 1;
  createdAtUtc: IsoUtc;
  platform: NodeJS.Platform;
  template: FolderTemplate;
  project: ProjectSettings;
  cameraNames: CameraNameTable;
  mode: CopyMode;
  strict: boolean;
  sessionId: SessionId;
  speeds: PlanSpeeds;
  sources: BasisSource[];
  /** By item id (every scanned file of every source). */
  items: Record<string, BasisItem>;
  destinations: BasisDestination[];
  /** Sets of item ids (different sources) with identical content, in plan order. */
  identical: string[][];
  gps: GpsCalibration[];
}

export interface BasisSource {
  input: PlanSourceInput;
  entries: ScanEntry[];
  classifications: Classification[];
  groups: MediaGroup[];
  scanIssues: ScanIssue[];
  skippedOs: string[];
  listingHash: string;
  hasDriveJson: boolean;
}

export interface BasisPresence {
  destinationId: string;
  relPath: string;
  via: 'registry' | 'content';
  registered: boolean;
}

export interface BasisItem {
  itemId: string;
  capture: CaptureMeta | null;
  metadataError: string | null;
  partialHash: string | null;
  hash: FileHash | null;
  readError: string | null;
  presence: BasisPresence[];
  destinationNotes: {
    destinationId: string;
    code: 'registry-file-missing' | 'destination-copy-differs';
    relPath: string;
  }[];
}

export interface BasisDestination {
  info: DestinationInfo;
  projectFolder: string;
  projectFolderState: ProjectFolderState;
  /** The folder was found through `_DIT/project.json` under a different name (renamed manually). */
  renamedFrom: string | null;
  /** The rendered folder name was taken by another project's folder (suffix applied). */
  collidedWith: string | null;
  projectJsonFound: boolean;
  /** Fold keys of every path that is taken (files on disk in the project folder + registry-held paths). */
  takenKeys: string[];
  existingCategories: string[];
  existingFiles: { relPath: string; sizeBytes: number }[];
  writeTest: WriteTestResult | null;
}

/** A plan still open for edits: the shared `Plan` plus its analysis basis (server-side only). */
export interface PlannerPlan extends Plan {
  basis: PlanBasis;
}

/** Input of the copy engine, produced from an approved plan by `toCopyPlanInput`. */
export interface CopyItem {
  itemId: string;
  sourceAbsPath: string;
  sourceRelPath: string;
  sizeBytes: number;
  mtimeMs: number;
  targets: { destinationId: string; destRoot: string; relPath: string }[];
  groupId?: string;
}

export interface CopyPlanInput {
  planId: string;
  planHash: string;
  sessionId: string;
  items: CopyItem[];
  destinations: {
    destinationId: string;
    root: string;
    physicalDiskKey: string | null;
    deviceKind: string;
  }[];
  mode: 'auto' | 'parallel' | 'cascade';
}
