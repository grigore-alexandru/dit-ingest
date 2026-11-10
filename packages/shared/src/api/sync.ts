import { z } from 'zod';
import {
  BytesSchema,
  CountSchema,
  DriveIdSchema,
  IsoUtcSchema,
  ProjectIdSchema,
  REPLICA_STATUSES,
  RelPathSchema,
  Sha256Schema,
} from './common.js';

export const ReplicaSchema = z.object({
  driveId: DriveIdSchema,
  name: z.string(),
  role: z.enum(['master', 'backup']),
  status: z.enum(REPLICA_STATUSES),
  connected: z.boolean(),
  lastSyncedAt: IsoUtcSchema.nullable(),
  files: CountSchema,
  bytes: BytesSchema,
});
export type Replica = z.infer<typeof ReplicaSchema>;

export const SYNC_ACTION_KINDS = [
  'copy', // new file on one side → copy with verification
  'move', // same hash, different path → move, no re-copy
  'update', // modified → copy, old version kept in _DIT/Versions
  'conflict', // modified differently on both → both kept, user chooses
  'delete', // deleted on one side → quarantine on approval (never automatic)
  'restore', // missing / corrupt on one side → restore from the healthy copy
  'postpone', // file growing during sync (active export) → postponed
] as const;
export const SyncActionKindSchema = z.enum(SYNC_ACTION_KINDS);

export const SyncActionSchema = z.object({
  actionId: z.string().min(1),
  kind: SyncActionKindSchema,
  fromDriveId: DriveIdSchema.nullable(),
  toDriveId: DriveIdSchema.nullable(),
  path: RelPathSchema,
  newPath: RelPathSchema.nullable(), // for `move`
  sizeBytes: BytesSchema,
  reason: z.string(),
  /** Destructive kinds (`delete`, `conflict` resolution) are never preselected. */
  selectedByDefault: z.boolean(),
  /** For `conflict`: which version to keep as current; both are always preserved. */
  conflictChoices: z.array(DriveIdSchema).nullable(),
});
export type ApiSyncAction = z.infer<typeof SyncActionSchema>;

/** POST /api/sync `{ projectId }` — `dit sync <project>`: compare replicas and propose actions. */
export const SyncRequestSchema = z.object({ projectId: ProjectIdSchema });
export type SyncRequest = z.input<typeof SyncRequestSchema>;

export const SyncProposalSchema = z.object({
  proposalId: z.string().min(1),
  proposalHash: Sha256Schema,
  projectId: ProjectIdSchema,
  projectName: z.string(),
  createdAt: IsoUtcSchema,
  replicas: z.array(ReplicaSchema),
  actions: z.array(SyncActionSchema),
  /** e.g. "HDD 'LaCie 4TB' not connected — sync pending". */
  pendingReason: z.string().nullable(),
});
export type ApiSyncProposal = z.infer<typeof SyncProposalSchema>;

/**
 * POST /api/sync/:proposalId/approve — approve the selected actions; returns the sync `Job`.
 * 409 `PLAN_HASH_MISMATCH` when the proposal changed, `PLAN_EXPIRED` when a replica changed.
 */
export const ApproveSyncRequestSchema = z.object({
  proposalHash: Sha256Schema,
  actionIds: z.array(z.string().min(1)).min(1),
  /** For conflicts: actionId → driveId whose version becomes current. */
  conflictResolutions: z.record(DriveIdSchema).optional(),
});
export type ApproveSyncRequest = z.input<typeof ApproveSyncRequestSchema>;
