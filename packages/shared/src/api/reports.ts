import { z } from 'zod';
import {
  BytesSchema,
  CARD_HEALTHS,
  CardIdSchema,
  CountSchema,
  DEVICE_KINDS,
  DriveIdSchema,
  EXCLUDE_REASONS,
  FS_TYPES,
  IsoUtcSchema,
  ProjectIdSchema,
  SessionIdSchema,
} from './common.js';

export const ReportSummarySchema = z.object({
  sessionId: SessionIdSchema,
  projectId: ProjectIdSchema,
  projectName: z.string(),
  startedAt: IsoUtcSchema,
  endedAt: IsoUtcSchema.nullable(),
  outcome: z.enum(['ok', 'warnings', 'errors', 'unbalanced', 'incomplete']),
  cards: z.array(z.string()), // short labels
  drives: z.array(z.string()),
  files: CountSchema,
  bytes: BytesSchema,
});
export type ReportSummary = z.infer<typeof ReportSummarySchema>;

/** GET /api/reports?projectId=&limit= */
export const ReportsQuerySchema = z.object({
  projectId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export const ReportsResponseSchema = z.object({ reports: z.array(ReportSummarySchema) });
export type ReportsResponse = z.infer<typeof ReportsResponseSchema>;

/** GET /api/reports/:session — `dit report <session>` (the JSON form of the session report). */
export const SessionReportSchema = ReportSummarySchema.extend({
  sources: z.array(
    z.object({
      cardId: CardIdSchema.nullable(),
      label: z.string(),
      serial: z.string().nullable(),
      capacityBytes: BytesSchema,
      generation: z.number().int().nullable(),
      readerName: z.string().nullable(),
    }),
  ),
  destinations: z.array(
    z.object({
      driveId: DriveIdSchema,
      name: z.string(),
      fsType: z.enum(FS_TYPES),
      freeBeforeBytes: BytesSchema,
      freeAfterBytes: BytesSchema,
      avgBytesPerSec: z.number().nonnegative(),
    }),
  ),
  summary: z.object({
    copiedFiles: CountSchema,
    copiedBytes: BytesSchema,
    alreadyPresent: CountSchema,
    duplicates: CountSchema,
    excluded: z.array(z.object({ reason: z.enum(EXCLUDE_REASONS), files: CountSchema })),
    errors: CountSchema,
    retries: CountSchema,
  }),
  accounting: z.array(
    z.object({
      cardLabel: z.string(),
      cardTotal: CountSchema,
      copied: CountSchema,
      alreadyPresent: CountSchema,
      duplicates: CountSchema,
      excluded: CountSchema,
      failed: CountSchema,
      unreadable: CountSchema,
      balanced: z.boolean(),
    }),
  ),
  timeCorrections: z.array(
    z.object({ camera: z.string(), offsetMinutes: z.number().int(), source: z.string() }),
  ),
  integrity: z.object({
    algorithm: z.literal('xxh128'),
    alsoMd5: z.boolean(),
    mhlManifests: z.array(z.string()),
    levels: z.array(
      z.object({
        name: z.string(),
        result: z.enum(['pass', 'fail', 'skipped']),
        detail: z.string(),
      }),
    ),
  }),
  narrative: z.string(),
  /** Relative URLs of the rendered files (served with the same bearer auth). */
  files: z.object({
    html: z.string().nullable(),
    pdf: z.string().nullable(),
    json: z.string().nullable(),
  }),
});
export type ApiSessionReport = z.infer<typeof SessionReportSchema>;

/** GET /api/history?q=&limit=&cursor= — searchable session history (q matches project, card, drive, file name). */
export const HistoryQuerySchema = z.object({
  q: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  cursor: z.string().optional(),
});
export type HistoryQuery = z.input<typeof HistoryQuerySchema>;
export const HistoryResponseSchema = z.object({
  sessions: z.array(ReportSummarySchema),
  nextCursor: z.string().nullable(),
});
export type HistoryResponse = z.infer<typeof HistoryResponseSchema>;

// ---------------------------------------------------------------- registry

export const CardRecordSchema = z.object({
  cardId: CardIdSchema,
  shortLabel: z.string().nullable(),
  label: z.string().nullable(),
  serial: z.string().nullable(),
  capacityBytes: BytesSchema,
  generation: z.number().int().min(1),
  health: z.enum(CARD_HEALTHS),
  files: CountSchema,
  bytes: BytesSchema,
  /** Distinct physical drives holding every media file verified (G7 uses `requiredCopies`). */
  verifiedCopies: CountSchema,
  cameras: z.array(z.string()),
  firstSeenAt: IsoUtcSchema,
  lastSeenAt: IsoUtcSchema,
  connected: z.boolean(),
});
export type CardRecord = z.infer<typeof CardRecordSchema>;
export const CardsResponseSchema = z.object({ cards: z.array(CardRecordSchema) });
export type CardsResponse = z.infer<typeof CardsResponseSchema>;

export const DriveRecordSchema = z.object({
  driveId: DriveIdSchema,
  name: z.string(),
  kind: z.enum(DEVICE_KINDS),
  fsType: z.enum(FS_TYPES),
  capacityBytes: BytesSchema,
  freeBytes: BytesSchema,
  physicalDiskKey: z.string().nullable(),
  files: CountSchema,
  bytes: BytesSchema,
  projects: z.array(z.string()),
  lastVerifiedAt: IsoUtcSchema.nullable(),
  /** Health-check reminder due (every 90 days by default). */
  healthCheckDue: z.boolean(),
  lastSeenAt: IsoUtcSchema,
  connected: z.boolean(),
});
export type DriveRecord = z.infer<typeof DriveRecordSchema>;
export const DrivesResponseSchema = z.object({ drives: z.array(DriveRecordSchema) });
export type DrivesResponse = z.infer<typeof DrivesResponseSchema>;

/** POST /api/reports/:id/narrative — `dit report <session> --narrative-file f`: attaches Claude's narrative. */
export const AttachNarrativeRequestSchema = z.object({ text: z.string().min(1).max(100_000) });
export type AttachNarrativeRequest = z.input<typeof AttachNarrativeRequestSchema>;

export const REPORT_FILE_KINDS = ['html', 'pdf', 'json'] as const;
export const ReportFileParamsSchema = z.object({
  id: SessionIdSchema,
  kind: z.enum(REPORT_FILE_KINDS),
});
