import { z } from 'zod';
import {
  BytesSchema,
  CATEGORIES,
  CameraClockSchema,
  CardIdSchema,
  CountSchema,
  DriveIdSchema,
  EXCLUDE_REASONS,
  FILE_ROLES,
  IsoUtcSchema,
  LocalDateSchema,
  LocalDateTimeSchema,
  PlanIdSchema,
  ProjectIdSchema,
  ProjectSettingsSchema,
  RelPathSchema,
  Sha256Schema,
  TIME_CONFIDENCES,
  TIME_SOURCES,
  ThumbnailIdSchema,
  VolumeKeySchema,
  ZoneSegmentSchema,
} from './common.js';

/** Per-destination outcome of a planned file (diff against what already exists there). */
export const DiffOutcomeSchema = z.enum(['new', 'existing', 'conflict']);
export type DiffOutcome = z.infer<typeof DiffOutcomeSchema>;

export const PlanItemSchema = z.object({
  itemId: z.string().min(1),
  /** Items of one group (RAW + JPEG + sidecars) move together. */
  groupId: z.string().min(1),
  sourceVolumeKey: VolumeKeySchema,
  sourcePath: z.string().min(1), // relative to the source root
  originalName: z.string().min(1),
  /** Final path relative to the project folder; null while the item sits in the inbox. */
  targetPath: RelPathSchema.nullable(),
  sizeBytes: BytesSchema,
  category: z.enum(CATEGORIES),
  role: z.enum(FILE_ROLES),
  cameraKey: z.string().min(1),
  captureUtc: IsoUtcSchema.nullable(),
  /** Capture time in the project zone after camera offset (display). */
  captureLocal: LocalDateTimeSchema.nullable(),
  timeSource: z.enum(TIME_SOURCES),
  timeConfidence: z.enum(TIME_CONFIDENCES),
  /** Project day (`YYYY-MM-DD`, cutoff-shifted); null = in inbox. */
  day: LocalDateSchema.nullable(),
  diff: z.array(
    z.object({
      driveId: DriveIdSchema,
      outcome: DiffOutcomeSchema,
      existingPath: RelPathSchema.nullable(),
    }),
  ),
  thumbnailId: ThumbnailIdSchema.nullable(),
  /** E.g. "path longer than 240 characters", "name sanitized: ':' → '_'". */
  warnings: z.array(z.string()),
});
export type ApiPlanItem = z.infer<typeof PlanItemSchema>;

/** Folder of the final tree (identical on every destination), with totals of its whole subtree. */
export interface PlanTreeNode {
  name: string;
  path: string; // project-relative; "" for the project root
  files: number;
  bytes: number;
  newFiles: number;
  existingFiles: number;
  conflicts: number;
  children: PlanTreeNode[];
}
export const PlanTreeNodeSchema: z.ZodType<PlanTreeNode> = z.lazy(() =>
  z.object({
    name: z.string(),
    path: z.string(),
    files: CountSchema,
    bytes: BytesSchema,
    newFiles: CountSchema,
    existingFiles: CountSchema,
    conflicts: CountSchema,
    children: z.array(PlanTreeNodeSchema),
  }),
);

export const PlanCameraSchema = z.object({
  cameraKey: z.string().min(1),
  /** Editable label used in file names, e.g. "A6400". */
  label: z.string().min(1),
  model: z.string(),
  serial: z.string().nullable(),
  items: CountSchema,
  clock: CameraClockSchema,
  /** Calibration samples: "this clip appears at 22:14, 5 November — correct?". */
  samples: z.array(
    z.object({
      itemId: z.string().min(1),
      thumbnailId: ThumbnailIdSchema.nullable(),
      captureLocal: LocalDateTimeSchema,
      zone: z.string(),
      originalName: z.string(),
    }),
  ),
});
export type ApiPlanCamera = z.infer<typeof PlanCameraSchema>;

export const InboxEntrySchema = z.object({
  itemId: z.string().min(1),
  reason: z.enum(['before-project', 'after-project', 'no-time', 'other-project-range']),
  /** Suggested assignment (e.g. matching another project's date range). */
  suggestion: z.string().nullable(),
});
export type InboxEntry = z.infer<typeof InboxEntrySchema>;

export const ExcludedEntrySchema = z.object({
  sourceVolumeKey: VolumeKeySchema,
  sourcePath: z.string().min(1),
  sizeBytes: BytesSchema,
  reason: z.enum(EXCLUDE_REASONS),
  detail: z.string(),
  /** Set for user exclusions so they can be reverted with an `include` edit. */
  itemId: z.string().nullable(),
});
export type ExcludedEntry = z.infer<typeof ExcludedEntrySchema>;

export const DuplicateEntrySchema = z.object({
  sourceVolumeKey: VolumeKeySchema,
  sourcePath: z.string().min(1),
  sizeBytes: BytesSchema,
  /** Where the identical content already lives (registry or another source in this plan). */
  duplicateOf: z.string(),
});
export type DuplicateEntry = z.infer<typeof DuplicateEntrySchema>;

export const PlanDestinationSchema = z.object({
  driveId: DriveIdSchema,
  name: z.string(),
  freeBytes: BytesSchema,
  /** Bytes of new files to write. */
  requiredBytes: BytesSchema,
  /** max(2 % of required, 2 GiB). */
  marginBytes: BytesSchema,
  sufficient: z.boolean(),
  estimatedSeconds: z.number().nonnegative(),
  newFiles: CountSchema,
  existingFiles: CountSchema,
  conflicts: CountSchema,
});
export type ApiPlanDestination = z.infer<typeof PlanDestinationSchema>;

export const PlanDaySchema = z.object({
  day: LocalDateSchema,
  /** "Day 01 - 05.11.2026" (Day 00 for pre-start footage). */
  label: z.string(),
  files: CountSchema,
  bytes: BytesSchema,
  thumbnailIds: z.array(ThumbnailIdSchema),
});
export type PlanDay = z.infer<typeof PlanDaySchema>;

/** G6 accounting per source: cardTotal must equal the sum, otherwise `balanced` is false. */
export const PlanAccountingSchema = z.object({
  sourceVolumeKey: VolumeKeySchema,
  cardTotal: CountSchema,
  toCopy: CountSchema,
  alreadyPresent: CountSchema,
  duplicates: CountSchema,
  excluded: CountSchema,
  inbox: CountSchema,
  balanced: z.boolean(),
});

export const PLAN_STATES = ['draft', 'approved', 'expired', 'executing', 'executed'] as const;
export const PlanStateSchema = z.enum(PLAN_STATES);

export const PlanSchema = z.object({
  planId: PlanIdSchema,
  /** sha256 over the canonical plan content; changes on every edit. Approval must quote it. */
  planHash: Sha256Schema,
  state: PlanStateSchema,
  /** Present when state is `expired`, e.g. "card SD-07 changed since the plan was built". */
  expiredReason: z.string().nullable(),
  createdAt: IsoUtcSchema,
  approvedAt: IsoUtcSchema.nullable(),
  project: ProjectSettingsSchema,
  projectFolderName: z.string(),
  sources: z.array(
    z.object({
      volumeKey: VolumeKeySchema,
      cardId: CardIdSchema.nullable(),
      label: z.string(),
      fileCount: CountSchema,
      totalBytes: BytesSchema,
    }),
  ),
  destinations: z.array(PlanDestinationSchema),
  tree: PlanTreeNodeSchema,
  items: z.array(PlanItemSchema),
  days: z.array(PlanDaySchema),
  cameras: z.array(PlanCameraSchema),
  inbox: z.array(InboxEntrySchema),
  excluded: z.array(ExcludedEntrySchema),
  duplicates: z.array(DuplicateEntrySchema),
  /** itemIds whose capture time has `low` / `none` confidence. */
  lowConfidence: z.array(z.string()),
  accounting: z.array(PlanAccountingSchema),
  /** Reasons the plan cannot be approved yet (inbox non-empty, space, unbalanced accounting…). */
  blockers: z.array(z.string()),
  approvable: z.boolean(),
  estimatedSeconds: z.number().nonnegative(),
});
export type ApiPlan = z.infer<typeof PlanSchema>;

/** POST /api/plans — `dit plan --project …`. Builds a draft plan (dry-run, nothing is written). */
export const BuildPlanRequestSchema = z.object({
  projectId: ProjectIdSchema,
  sources: z.array(VolumeKeySchema).min(1),
  destinations: z.array(DriveIdSchema).min(1),
  /** Per-plan overrides of project settings (not persisted to the project). */
  overrides: z
    .object({
      zones: z.array(ZoneSegmentSchema).min(1),
      cameraClocks: z.array(CameraClockSchema),
      dayCutoff: z.string().regex(/^\d{2}:\d{2}$/),
      renameFiles: z.boolean(),
    })
    .partial()
    .optional(),
});
export type BuildPlanRequest = z.input<typeof BuildPlanRequestSchema>;

const ItemRefsSchema = z
  .object({
    itemIds: z.array(z.string().min(1)).default([]),
    groupIds: z.array(z.string().min(1)).default([]),
  })
  .refine((r) => r.itemIds.length + r.groupIds.length > 0, 'itemIds or groupIds required');

export const InboxTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('day'), day: LocalDateSchema }),
  z.object({ kind: z.literal('other-project'), projectId: ProjectIdSchema }),
  z.object({ kind: z.literal('unsorted') }),
]);
export type InboxTarget = z.input<typeof InboxTargetSchema>;

export const PlanEditSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('move-to-day'), refs: ItemRefsSchema, day: LocalDateSchema }),
  z.object({
    op: z.literal('set-camera-label'),
    cameraKey: z.string().min(1),
    label: z.string().min(1),
  }),
  /** "Correct?" adjustment from a calibration sample: applies to the whole camera. */
  z.object({
    op: z.literal('set-camera-offset'),
    cameraKey: z.string().min(1),
    offsetMinutes: z.number().int(),
  }),
  z.object({ op: z.literal('exclude'), refs: ItemRefsSchema, note: z.string().optional() }),
  z.object({ op: z.literal('include'), refs: ItemRefsSchema }),
  z.object({ op: z.literal('assign-inbox'), refs: ItemRefsSchema, target: InboxTargetSchema }),
]);
export type ApiPlanEdit = z.input<typeof PlanEditSchema>;

/**
 * PATCH /api/plans/:id — applies edits atomically to a `draft` plan and returns it with a new hash.
 * 409 `PLAN_NOT_APPROVABLE` if the plan is not a draft.
 */
export const PatchPlanRequestSchema = z.object({ edits: z.array(PlanEditSchema).min(1) });
export type PatchPlanRequest = z.input<typeof PatchPlanRequestSchema>;

/**
 * POST /api/plans/:id/approve — `dit approve <plan-id>`. Freezes the plan.
 * 409 `PLAN_HASH_MISMATCH` (hash differs from the current plan), `PLAN_NOT_APPROVABLE`
 * (blockers, e.g. inbox non-empty), `PLAN_EXPIRED`.
 */
export const ApprovePlanRequestSchema = z.object({ planHash: Sha256Schema });
export type ApprovePlanRequest = z.input<typeof ApprovePlanRequestSchema>;
