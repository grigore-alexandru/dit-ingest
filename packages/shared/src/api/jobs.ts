import { z } from 'zod';
import {
  BytesSchema,
  CountSchema,
  DriveIdSchema,
  FileStatusSchema,
  IsoUtcSchema,
  JobIdSchema,
  JobStateSchema,
  PlanIdSchema,
  ProjectIdSchema,
  RelPathSchema,
  SessionIdSchema,
  VolumeKeySchema,
} from './common.js';

/** Live counter of one destination folder: "X of Y". */
export const FolderProgressSchema = z.object({
  path: RelPathSchema, // project-relative folder path, e.g. "Photos/Day 01 - 05.11.2026"
  done: CountSchema, // files Verified in this folder (and below: counters are per folder, not cumulative)
  total: CountSchema,
  bytesDone: BytesSchema,
  bytesTotal: BytesSchema,
});
export type FolderProgress = z.infer<typeof FolderProgressSchema>;

export const DestinationProgressSchema = z.object({
  driveId: DriveIdSchema,
  name: z.string(),
  state: z.enum(['active', 'waiting', 'suspended', 'gone', 'done']),
  bytesPerSec: z.number().nonnegative(),
  bytesDone: BytesSchema,
  bytesTotal: BytesSchema,
  filesDone: CountSchema,
  filesTotal: CountSchema,
  /** Every folder that receives files in this job (leaf and intermediate folders that hold files). */
  folders: z.array(FolderProgressSchema),
});
export type DestinationProgress = z.infer<typeof DestinationProgressSchema>;

export const SourceProgressSchema = z.object({
  volumeKey: VolumeKeySchema,
  label: z.string(),
  bytesPerSec: z.number().nonnegative(),
  bytesRead: BytesSchema,
  bytesTotal: BytesSchema,
});
export type SourceProgress = z.infer<typeof SourceProgressSchema>;

export const FileProgressSchema = z.object({
  fileId: z.string().min(1), // = ApiPlanItem.itemId for ingest jobs
  name: z.string(), // final file name
  sourceVolumeKey: VolumeKeySchema,
  sizeBytes: BytesSchema,
  /** Overall status (worst / least advanced over destinations). */
  status: FileStatusSchema,
  destinations: z.array(
    z.object({
      driveId: DriveIdSchema,
      status: FileStatusSchema,
      bytesDone: BytesSchema,
      targetPath: RelPathSchema,
    }),
  ),
  retries: CountSchema,
  error: z.string().nullable(),
});
export type FileProgress = z.infer<typeof FileProgressSchema>;

/**
 * Progress snapshot, pushed over WS at most 10 times per second per job.
 * `files` is a delta: the in-flight files plus every file whose status changed since the previous
 * snapshot. When `full` is true (first snapshot after connect / resubscribe, and GET /api/jobs/:id)
 * it lists every file of the job and clients must replace their file table.
 */
export const ProgressSnapshotSchema = z.object({
  jobId: JobIdSchema,
  seq: z.number().int().nonnegative(), // strictly increasing per job
  at: IsoUtcSchema,
  state: JobStateSchema,
  totals: z.object({
    files: CountSchema,
    filesVerified: CountSchema, // terminal-success files (Verified + already-present)
    filesFailed: CountSchema, // Failed + Unreadable + Mismatch
    bytes: BytesSchema, // total bytes to write over all destinations
    bytesDone: BytesSchema, // bytes written and verified over all destinations
  }),
  /** Aggregate instantaneous write throughput over the last ~1 s (bytes/s, all destinations). */
  bytesPerSec: z.number().nonnegative(),
  sources: z.array(SourceProgressSchema),
  destinations: z.array(DestinationProgressSchema),
  full: z.boolean(),
  files: z.array(FileProgressSchema),
});
export type ProgressSnapshot = z.infer<typeof ProgressSnapshotSchema>;

export const JobSchema = z.object({
  jobId: JobIdSchema,
  kind: z.enum(['ingest', 'verify', 'sync']),
  state: JobStateSchema,
  title: z.string(),
  planId: PlanIdSchema.nullable(),
  projectId: ProjectIdSchema.nullable(),
  sessionId: SessionIdSchema.nullable(),
  createdAt: IsoUtcSchema,
  startedAt: IsoUtcSchema.nullable(),
  endedAt: IsoUtcSchema.nullable(),
  error: z.string().nullable(),
  /** Latest snapshot with `full: true`. */
  progress: ProgressSnapshotSchema,
});
export type Job = z.infer<typeof JobSchema>;

/**
 * POST /api/jobs — `dit run <plan-id>`. The plan must be `approved`; the server re-validates card
 * fingerprint, destinations and space (G10) and answers 409 `PLAN_EXPIRED` if anything changed.
 */
export const CreateJobRequestSchema = z.object({ planId: PlanIdSchema });
export type CreateJobRequest = z.input<typeof CreateJobRequestSchema>;

/** POST /api/jobs/:id/{pause,resume,cancel} take `{}` and return the updated `Job`. */
export const JOB_ACTIONS = ['pause', 'resume', 'cancel'] as const;
export type JobAction = (typeof JOB_ACTIONS)[number];

/** POST /api/verify — `dit verify <drive|project> [--cold]`. Returns the created verify `Job`. */
export const VerifyRequestSchema = z.object({
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('drive'), driveId: DriveIdSchema }),
    z.object({ kind: z.literal('project'), projectId: ProjectIdSchema }),
  ]),
  /** `standard` = re-hash against the manifest; `cold` = also bypass the OS cache (re-mount / no-cache reads). */
  mode: z.enum(['standard', 'cold']).default('standard'),
});
export type VerifyRequest = z.input<typeof VerifyRequestSchema>;
