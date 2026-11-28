import { z } from 'zod';
import {
  BytesSchema,
  CARD_HEALTHS,
  CARD_RECOGNITIONS,
  CATEGORIES,
  CardIdSchema,
  CountSchema,
  DriveIdSchema,
  IsoUtcSchema,
  JobIdSchema,
  JobStateSchema,
  LocalDateTimeSchema,
  ProjectIdSchema,
  VolumeInfoSchema,
  VolumeKeySchema,
} from './common.js';

/** A card / folder source currently attached. Sources are never written (G1). */
export const SourceSchema = z.object({
  volume: VolumeInfoSchema,
  /** `card` = removable media with DCIM/PRIVATE/etc.; `folder` = user-picked folder on any disk. */
  sourceKind: z.enum(['card', 'folder']),
  /** For `folder` sources: absolute folder picked by the user. */
  folderPath: z.string().nullable(),
  card: z
    .object({
      cardId: CardIdSchema,
      generation: z.number().int().min(1),
      recognition: z.enum(CARD_RECOGNITIONS),
      shortLabel: z.string().nullable(),
      health: z.enum(CARD_HEALTHS),
    })
    .nullable(),
  /** Card reader model when known (e.g. "SanDisk Extreme PRO SD UHS-II"). */
  readerName: z.string().nullable(),
  scan: z.object({
    state: z.enum(['not-scanned', 'scanning', 'scanned', 'error']),
    fileCount: CountSchema,
    totalBytes: BytesSchema,
    /** Detected camera labels, e.g. ["Sony A6400"]. */
    cameras: z.array(z.string()),
    byCategory: z.array(
      z.object({ category: z.enum(CATEGORIES), files: CountSchema, bytes: BytesSchema }),
    ),
    /** Included files per extension (upper case, no dot; "" for none), largest first. */
    byExtension: z.array(
      z.object({
        ext: z.string(),
        category: z.enum(CATEGORIES),
        files: CountSchema,
        bytes: BytesSchema,
      }),
    ),
    firstCaptureLocal: LocalDateTimeSchema.nullable(),
    lastCaptureLocal: LocalDateTimeSchema.nullable(),
    scannedAt: IsoUtcSchema.nullable(),
    error: z.string().nullable(),
  }),
});
export type Source = z.infer<typeof SourceSchema>;

/** A destination drive (has `_DIT/drive.json`) or a candidate volume that could be initialised. */
export const DestinationSchema = z.object({
  volume: VolumeInfoSchema.nullable(), // null when known from the registry but not connected
  driveId: DriveIdSchema.nullable(), // null = volume without drive.json (not yet a DIT drive)
  name: z.string(),
  connected: z.boolean(),
  /** Warnings shown in the picker: e.g. "FAT32: files > 4 GiB cannot be stored", "network volume". */
  warnings: z.array(z.string()),
  /** Projects present on this drive. */
  projects: z.array(z.object({ projectId: ProjectIdSchema, folderName: z.string() })),
  lastSeenAt: IsoUtcSchema.nullable(),
});
export type Destination = z.infer<typeof DestinationSchema>;

export const JobSummarySchema = z.object({
  jobId: JobIdSchema,
  kind: z.enum(['ingest', 'verify', 'sync']),
  state: JobStateSchema,
  title: z.string(),
  createdAt: IsoUtcSchema,
  bytesDone: BytesSchema,
  bytesTotal: BytesSchema,
  filesDone: CountSchema,
  filesTotal: CountSchema,
});
export type JobSummary = z.infer<typeof JobSummarySchema>;

/** Files that exist in a single verified copy (persistent banner). */
export const SingleCopySummarySchema = z.object({
  files: CountSchema,
  bytes: BytesSchema,
  cards: z.array(
    z.object({ cardId: CardIdSchema, shortLabel: z.string().nullable(), files: CountSchema }),
  ),
});
export type SingleCopySummary = z.infer<typeof SingleCopySummarySchema>;

/** GET /api/status — `dit status`. */
export const StatusResponseSchema = z.object({
  engine: z.object({
    version: z.string(),
    startedAt: IsoUtcSchema,
    now: IsoUtcSchema,
    platform: z.enum(['darwin', 'win32']),
  }),
  sources: z.array(SourceSchema),
  destinations: z.array(DestinationSchema),
  jobs: z.array(JobSummarySchema),
  singleCopy: SingleCopySummarySchema,
  /** Projects whose replica sync is waiting for a drive to be connected. */
  pendingSyncs: z.array(
    z.object({
      projectId: ProjectIdSchema,
      projectName: z.string(),
      missingDrives: z.array(z.string()),
    }),
  ),
});
export type StatusResponse = z.infer<typeof StatusResponseSchema>;

/** GET /api/sources */
export const SourcesResponseSchema = z.object({ sources: z.array(SourceSchema) });
export type SourcesResponse = z.infer<typeof SourcesResponseSchema>;

/** GET /api/destinations */
export const DestinationsResponseSchema = z.object({ destinations: z.array(DestinationSchema) });
export type DestinationsResponse = z.infer<typeof DestinationsResponseSchema>;

/** POST /api/scan — `dit scan`. Empty `sources` = scan every attached source. */
export const ScanRequestSchema = z.object({
  sources: z.array(VolumeKeySchema).optional(),
  /** Adds a folder source (read-only) before scanning. */
  folderPaths: z.array(z.string().min(1)).optional(),
});
export type ScanRequest = z.infer<typeof ScanRequestSchema>;
export const ScanResponseSchema = z.object({ sources: z.array(SourceSchema) });
export type ScanResponse = z.infer<typeof ScanResponseSchema>;

/**
 * POST /api/eject — `dit eject <card>`. Refused with 409 `NOT_SAFE_TO_EJECT` while a job reads the
 * card or (unless `allowUnverified`) while any media file of it is not Verified on `requiredCopies` drives.
 */
export const EjectRequestSchema = z.object({
  volumeKey: VolumeKeySchema,
  allowUnverified: z.boolean().default(false),
});
export type EjectRequest = z.input<typeof EjectRequestSchema>;
export const EjectResponseSchema = z.object({
  ejected: z.boolean(),
  volumeKey: VolumeKeySchema,
  /** Present when `ejected` is false (OS refused: volume busy, etc.). */
  reason: z.string().nullable(),
});
export type EjectResponse = z.infer<typeof EjectResponseSchema>;

/**
 * POST /api/destinations — `dit dest add <path>`. Registers a folder (or a volume root) as a DIT
 * destination: creates `_DIT/drive.json` when missing (never on a source, G1) and remembers it.
 */
export const AddDestinationRequestSchema = z.object({
  path: z.string().min(1),
  /** Drive name used in reports; defaults to the folder name. */
  name: z.string().min(1).optional(),
});
export type AddDestinationRequest = z.input<typeof AddDestinationRequestSchema>;
export const AddDestinationResponseSchema = z.object({ destination: DestinationSchema });
export type AddDestinationResponse = z.infer<typeof AddDestinationResponseSchema>;
