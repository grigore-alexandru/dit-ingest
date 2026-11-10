import { z } from 'zod';
import {
  BytesSchema,
  CountSchema,
  DriveIdSchema,
  IsoUtcSchema,
  ProjectSettingsSchema,
  TEMPLATE_KINDS,
} from './common.js';

export const ProjectSchema = z.object({
  settings: ProjectSettingsSchema,
  /** Rendered project folder name, e.g. "Trip - Lisbon - November 2026". */
  folderName: z.string(),
  templateId: z.string().min(1),
  createdAt: IsoUtcSchema,
  updatedAt: IsoUtcSchema,
  /** Drives holding a replica of the project. */
  drives: z.array(z.object({ driveId: DriveIdSchema, name: z.string(), connected: z.boolean() })),
  files: CountSchema,
  bytes: BytesSchema,
});
export type Project = z.infer<typeof ProjectSchema>;

/** GET /api/projects */
export const ProjectsResponseSchema = z.object({ projects: z.array(ProjectSchema) });
export type ProjectsResponse = z.infer<typeof ProjectsResponseSchema>;

/** POST /api/projects — server assigns `projectId`; omitted fields take config defaults. */
export const CreateProjectRequestSchema = ProjectSettingsSchema.omit({ projectId: true })
  .partial({
    monthLabel: true,
    endDate: true,
    cameraClocks: true,
    dayCutoff: true,
    renameFiles: true,
    dayNightSplit: true,
    requiredCopies: true,
  })
  .extend({ templateId: z.string().min(1) });
export type CreateProjectRequest = z.input<typeof CreateProjectRequestSchema>;

/** PUT /api/projects/:id — full replacement of the editable settings. */
export const UpdateProjectRequestSchema = ProjectSettingsSchema.omit({ projectId: true }).extend({
  templateId: z.string().min(1),
});
export type UpdateProjectRequest = z.input<typeof UpdateProjectRequestSchema>;

/**
 * DELETE /api/projects/:id — removes the project from the app's project list only.
 * Never deletes files on any drive (G3). Response: `{ deleted: true }`.
 */
export const DeleteProjectResponseSchema = z.object({ deleted: z.literal(true) });

// ---------------------------------------------------------------- templates

/**
 * Tokens usable in template patterns:
 * `{Location}` `{Name}` `{Month YYYY}` `{Category}` (Photos|Videos|Audio) `{Day NN}` `{DD.MM.YYYY}`
 * `{Camera}` `{YYYYMMDD}` `{HHMMSS}` `{OriginalName}` `{ext}`.
 */
export const TEMPLATE_TOKENS = [
  '{Location}',
  '{Name}',
  '{Month YYYY}',
  '{Category}',
  '{Day NN}',
  '{DD.MM.YYYY}',
  '{Camera}',
  '{YYYYMMDD}',
  '{HHMMSS}',
  '{OriginalName}',
  '{ext}',
] as const;

export interface TemplateNode {
  id: string;
  /** Folder name pattern, e.g. "Day {Day NN} - {DD.MM.YYYY}" or a literal like "Selects". */
  pattern: string;
  /** `category` / `day` / `camera` levels repeat per value; `static` is created once. */
  role: 'static' | 'category' | 'day' | 'camera';
  children: TemplateNode[];
}
export const TemplateNodeSchema: z.ZodType<TemplateNode> = z.lazy(() =>
  z.object({
    id: z.string().min(1),
    pattern: z.string().min(1),
    role: z.enum(['static', 'category', 'day', 'camera']),
    children: z.array(TemplateNodeSchema),
  }),
);

export const TemplateSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(TEMPLATE_KINDS),
  name: z.string().min(1),
  builtin: z.boolean(),
  /** Project folder pattern, e.g. "Trip - {Location} - {Month YYYY}". */
  rootPattern: z.string().min(1),
  tree: z.array(TemplateNodeSchema),
  /** File name pattern applied when `renameFiles` is on. */
  fileNamePattern: z.string().min(1),
  updatedAt: IsoUtcSchema,
});
export type Template = z.infer<typeof TemplateSchema>;

/** GET /api/templates */
export const TemplatesResponseSchema = z.object({ templates: z.array(TemplateSchema) });
export type TemplatesResponse = z.infer<typeof TemplatesResponseSchema>;

/**
 * PUT /api/templates/:id — upsert. Built-in templates cannot be overwritten (409 `INVALID_INPUT`);
 * saving a built-in under a new id creates a custom copy.
 */
export const PutTemplateRequestSchema = TemplateSchema.omit({
  id: true,
  builtin: true,
  updatedAt: true,
});
export type PutTemplateRequest = z.input<typeof PutTemplateRequestSchema>;
