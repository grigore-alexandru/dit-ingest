import { z } from 'zod';
import {
  FILE_STATUSES,
  type CameraClock,
  type CardHealth,
  type CardId,
  type CardRecognition,
  type Category,
  type DeviceKind,
  type DriveId,
  type ExcludeReason,
  type FileHash,
  type FileRole,
  type FsType,
  type IsoUtc,
  type JobId,
  type JobState,
  type PlanId,
  type ProjectId,
  type ProjectSettings,
  type ReplicaStatus,
  type SessionId,
  type TemplateKind,
  type TimeConfidence,
  type TimeSource,
  type VolumeInfo,
  type ZoneSegment,
} from '../domain/index.js';

/**
 * Builds a const tuple that must list every member of the union `T` (compile error otherwise).
 * Keeps the zod enums below in lock-step with the domain unions.
 */
const enumOf =
  <T extends string>() =>
  <const A extends readonly [T, ...T[]]>(
    values: A & ([T] extends [A[number]] ? unknown : never),
  ): A =>
    values;

export const DEVICE_KINDS = enumOf<DeviceKind>()([
  'sd-card',
  'ssd',
  'hdd',
  'internal-laptop',
  'internal-desktop',
  'network',
  'disk-image',
  'unknown',
]);
export const FS_TYPES = enumOf<FsType>()([
  'exfat',
  'fat32',
  'fat16',
  'apfs',
  'hfs+',
  'ntfs',
  'refs',
  'smb',
  'afp',
  'nfs',
  'other',
]);
export const CARD_HEALTHS = enumOf<CardHealth>()([
  'safe-to-format',
  'single-copy',
  'errors',
  'incomplete',
]);
export const CARD_RECOGNITIONS = enumOf<CardRecognition>()([
  'same-unchanged',
  'same-new-files',
  'same-deleted-files',
  'reformatted',
  'unknown',
]);
export const REPLICA_STATUSES = enumOf<ReplicaStatus>()([
  'in-sync',
  'behind',
  'divergent',
  'missing',
]);
export const JOB_STATES = enumOf<JobState>()([
  'pending',
  'running',
  'paused',
  'interrupted',
  'completed',
  'failed',
  'cancelled',
]);
export const CATEGORIES = enumOf<Category>()(['photo', 'video', 'audio', 'other']);
export const FILE_ROLES = enumOf<FileRole>()([
  'primary',
  'sidecar',
  'proxy',
  'thumbnail',
  'system',
  'junk',
]);
export const EXCLUDE_REASONS = enumOf<ExcludeReason>()([
  'junk',
  'system',
  'proxy',
  'thumbnail',
  'user-excluded',
  'os-metadata',
]);
export const TIME_SOURCES = enumOf<TimeSource>()([
  'gps',
  'exif-offset',
  'exif-camera-offset',
  'video-utc',
  'video-local',
  'sidecar',
  'file-mtime',
  'user',
]);
export const TIME_CONFIDENCES = enumOf<TimeConfidence>()(['high', 'medium', 'low', 'none']);
export const TEMPLATE_KINDS = enumOf<TemplateKind>()(['trip', 'event', 'project']);

const branded = <T extends string>(base: z.ZodString) => base.transform((s) => s as T);
const uuid = () => z.string().uuid();

export const CardIdSchema = branded<CardId>(uuid());
export const DriveIdSchema = branded<DriveId>(uuid());
export const ProjectIdSchema = branded<ProjectId>(uuid());
export const SessionIdSchema = branded<SessionId>(uuid());
export const PlanIdSchema = branded<PlanId>(uuid());
export const JobIdSchema = branded<JobId>(uuid());
export const FileHashSchema = branded<FileHash>(z.string().regex(/^[0-9a-f]{32}$/));
export const IsoUtcSchema = branded<IsoUtc>(z.string().datetime({ offset: false }));
/** sha256 of the canonical plan / proposal JSON, 64 lowercase hex chars. */
export const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
/** Calendar date `YYYY-MM-DD` (project-local, no zone). */
export const LocalDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** Wall-clock `YYYY-MM-DDTHH:mm:ss` in the project zone (display only; never used for identity). */
export const LocalDateTimeSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
/** Opaque id of a thumbnail served by `GET /api/thumbnails/:id`. */
export const ThumbnailIdSchema = z.string().min(1).max(128);
/** OS-session volume key (`disk4s1`, `\\?\Volume{…}\`). Never an identity across sessions (G8). */
export const VolumeKeySchema = z.string().min(1);
/** Project-relative POSIX path, NFC. */
export const RelPathSchema = z.string().min(1);
export const BytesSchema = z.number().int().nonnegative();
export const CountSchema = z.number().int().nonnegative();

export const VolumeInfoSchema = z.object({
  volumeKey: VolumeKeySchema,
  mountPath: z.string(),
  label: z.string().nullable(),
  fsType: z.enum(FS_TYPES),
  fsTypeRaw: z.string(),
  volumeUuid: z.string().nullable(),
  volumeSerial: z.string().nullable(),
  capacityBytes: BytesSchema,
  freeBytes: BytesSchema,
  readOnly: z.boolean(),
  removable: z.boolean(),
  internal: z.boolean(),
  kind: z.enum(DEVICE_KINDS),
  physicalDiskKey: z.string().nullable(),
  busProtocol: z.string().nullable(),
  isDiskImage: z.boolean(),
  isNetwork: z.boolean(),
}) satisfies z.ZodType<VolumeInfo>;

export const ZoneSegmentSchema = z.object({
  zone: z.string().min(1),
  fromUtc: IsoUtcSchema.nullable(),
}) satisfies z.ZodType<ZoneSegment, z.ZodTypeDef, unknown>;

export const CameraClockSchema = z.object({
  cameraKey: z.string().min(1),
  offsetMinutes: z.number().int(),
  source: z.enum(['user', 'gps-calibration', 'reference-photo', 'default']),
}) satisfies z.ZodType<CameraClock>;

export const ProjectSettingsSchema = z.object({
  projectId: ProjectIdSchema,
  template: z.enum(TEMPLATE_KINDS),
  name: z.string().min(1),
  monthLabel: z.string().nullable(),
  startDate: LocalDateSchema,
  endDate: LocalDateSchema.nullable(),
  zones: z.array(ZoneSegmentSchema).min(1),
  cameraClocks: z.array(CameraClockSchema),
  dayCutoff: z.string().regex(/^\d{2}:\d{2}$/),
  renameFiles: z.boolean(),
  dayNightSplit: z.object({ enabled: z.boolean(), eveningOffsetMinutes: z.number().int() }),
  requiredCopies: z.number().int().min(1),
}) satisfies z.ZodType<ProjectSettings, z.ZodTypeDef, unknown>;

export const FileStatusSchema = z.enum(FILE_STATUSES);
export const JobStateSchema = z.enum(JOB_STATES);

/**
 * Error envelope for every non-2xx response.
 * `code` is a `DitErrorCode` from the server (UPPER_SNAKE) or `UNAUTHORIZED` (401).
 */
export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    message: z.string(),
    details: z.record(z.unknown()).optional(),
  }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

/** Empty JSON body `{}` for action endpoints that take no input. */
export const EmptySchema = z.object({}).strict();
