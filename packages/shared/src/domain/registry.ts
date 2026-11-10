import type { CardFingerprint } from './card.js';
import type { CardId, DriveId, FileHash, IsoUtc, ProjectId, SessionId } from './ids.js';
import type { TimeConfidence, TimeSource } from './media.js';
import type { CardRecognition, FileStatus, JobState, ReplicaStatus } from './status.js';
import type { TemplateKind } from './project.js';

/** One media file known to a registry: content identity, origin on the card and time data. */
export interface FileRecordInput {
  hash: FileHash;
  size: number;
  originalCardPath: string; // relative to the card root, '/' separators, NFC
  originalName: string; // file name as it was on the card (always kept)
  cardId: CardId | null;
  cardGeneration: number | null;
  cameraSerial: string | null;
  originalTime: string | null; // time as read from the file metadata, unmodified
  correctedTimeUtc: IsoUtc | null;
  timeSource: TimeSource | null;
  timeConfidence: TimeConfidence | null;
  projectId: ProjectId | null;
  sessionId: SessionId | null;
}
export interface FileRecord extends FileRecordInput {
  fileId: number;
  createdAt: IsoUtc;
}

/** Status of one file on one destination drive. `relPath` is relative to the drive root ('/', NFC). */
export interface FileDestination {
  fileId: number;
  driveId: DriveId;
  relPath: string | null;
  status: FileStatus;
  statusAt: IsoUtc;
  verifiedAt: IsoUtc | null;
}

export type SessionKind = 'ingest' | 'sync' | 'verify' | 'migration' | 'repair' | 'reindex';
export interface SessionRecord {
  sessionId: SessionId;
  kind: SessionKind;
  state: JobState;
  startedAt: IsoUtc;
  endedAt: IsoUtc | null;
  projectId: ProjectId | null;
  cardId: CardId | null;
  cardGeneration: number | null;
  note: string | null;
}

/** A card seen during a session (kept in the drive registry so the history travels with the drive). */
export interface CardObservation {
  cardId: CardId;
  generation: number;
  sessionId: SessionId | null;
  observedAt: IsoUtc;
  recognition: CardRecognition;
  fingerprint: CardFingerprint;
}

export interface ProjectRecord {
  projectId: ProjectId;
  name: string;
  template: TemplateKind;
  createdAt: IsoUtc;
}
export type ReplicaRole = 'master' | 'backup';
export interface ProjectReplica {
  projectId: ProjectId;
  driveId: DriveId;
  relPath: string; // project folder relative to the drive root
  role: ReplicaRole;
  status: ReplicaStatus;
  lastSyncAt: IsoUtc | null;
}

/** Catalog index entry: where a piece of content lives, with its status on that drive. */
export interface FileLocation {
  hash: FileHash;
  size: number;
  driveId: DriveId;
  relPath: string;
  status: FileStatus;
  updatedAt: IsoUtc;
}
