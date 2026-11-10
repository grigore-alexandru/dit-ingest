import type { FileStatus, JobState } from '@dit/shared';

/** One source file and every destination it must reach. Paths in `relPath` are '/'-separated, NFC. */
export interface CopyItem {
  itemId: string;
  sourceAbsPath: string;
  sourceRelPath: string;
  sizeBytes: number;
  mtimeMs: number;
  targets: CopyTarget[];
  groupId?: string;
}

export interface CopyTarget {
  destinationId: string;
  destRoot: string;
  /** Relative to `destRoot`. */
  relPath: string;
  /**
   * Project folder relative to `destRoot` (the MHL generation is written at `<destRoot>/<projectRelRoot>/ascmhl`).
   * Defaults to the first segment of `relPath`.
   */
  projectRelRoot?: string;
}

export type DestinationKind = 'ssd' | 'hdd' | 'network' | 'unknown' | (string & {});

export interface CopyDestination {
  destinationId: string;
  root: string;
  physicalDiskKey: string | null;
  deviceKind: DestinationKind;
}

export type CopyMode = 'auto' | 'parallel' | 'cascade';

export interface CopyPlanInput {
  planId: string;
  planHash: string;
  sessionId: string;
  items: CopyItem[];
  destinations: CopyDestination[];
  mode: CopyMode;
}

/** Registry adapter; `commitBatch` is called once per durable batch, AFTER the renames and the directory flush. */
export interface CommitSink {
  commitBatch(records: VerifiedRecord[]): Promise<void>;
  /** Used on resume: items already verified on a destination are skipped. */
  isVerified(itemId: string, destinationId: string): Promise<boolean>;
}

export interface VerifiedRecord {
  itemId: string;
  destinationId: string;
  /** Final relative path (relative to the destination root), suffixed when there was a collision. */
  relPath: string;
  xxh128: string;
  sizeBytes: number;
  verifiedAtUtc: string;
  sourceRelPath: string;
  collisionSuffixed: boolean;
  /** false → the verify read may have been served from the OS cache; the file needs a cold verify. */
  cacheBypassed: boolean;
  /** The destination already held an identical file at the final name (recognized by hash, not copied). */
  alreadyPresent?: boolean;
}

/** Called before every write-capable operation (G1: never a source path). */
export interface WriteGuard {
  assertWritable(absPath: string): void;
}

export type TransferMode = 'parallel' | 'cascade';

export type DestinationState = 'active' | 'suspended' | 'behind' | 'gone';

export interface FolderProgress {
  relDir: string;
  done: number;
  total: number;
}

export interface DestinationProgress {
  destinationId: string;
  state: DestinationState;
  filesDone: number;
  filesTotal: number;
  folders: FolderProgress[];
}

export interface FileProgress {
  itemId: string;
  destinationId: string;
  status: FileStatus;
}

export interface ProgressSnapshot {
  jobId: string;
  state: JobState;
  filesDone: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
  /** Moving average, MB = 10^6 bytes. */
  mbPerSec: number;
  etaSeconds: number | null;
  /** Per-file statuses that changed since the previous snapshot. */
  files: FileProgress[];
  destinations: DestinationProgress[];
}

export type PauseReason =
  'user' | 'no-space' | 'destination-gone' | 'destination-suspended' | 'commit-failed';

export type EngineEvent =
  | {
      type: 'state';
      jobId: string;
      state: JobState;
      reason?: PauseReason | 'source-gone';
      message?: string;
    }
  | { type: 'progress'; snapshot: ProgressSnapshot }
  | {
      type: 'alert';
      jobId: string;
      severity: 'warning' | 'error';
      code: string;
      message: string;
      itemId?: string;
      destinationId?: string;
    }
  | {
      type: 'mode';
      jobId: string;
      mode: TransferMode;
      primary: string[];
      secondary: string[];
      measuredMBps: Record<string, number>;
    }
  /** The job no longer needs the card: every item is final on the primary destination(s). */
  | {
      type: 'card-released';
      jobId: string;
      primaryDestinationIds: string[];
      allVerified: boolean;
    }
  | { type: 'destination-suspended'; jobId: string; destinationId: string; failures: number }
  | { type: 'destination-behind'; jobId: string; destinationId: string; pendingItemIds: string[] }
  | {
      type: 'mhl-written';
      jobId: string;
      destinationId: string;
      projectRoot: string;
      manifestPath: string;
      entries: number;
    };

export type EngineEventListener = (event: EngineEvent) => void;
