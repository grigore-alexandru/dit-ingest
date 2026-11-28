import { z } from 'zod';
import { CountSchema, DriveIdSchema, ProjectIdSchema, Sha256Schema } from './common.js';

const RenameItemSchema = z.object({
  /** Path relative to the project folder. */
  from: z.string().min(1),
  to: z.string().min(1),
});

/** Propose renaming already-ingested files of a project; nothing is touched until it is approved. */
export const RenameRequestSchema = z.object({
  projectId: ProjectIdSchema,
  /** Drive holding the copy to rename; defaults to the project's master copy. */
  driveId: DriveIdSchema.optional(),
  renames: z.array(RenameItemSchema).min(1),
});
export type RenameRequest = z.input<typeof RenameRequestSchema>;

export const RenameProposalSchema = z.object({
  proposalId: z.string().min(1),
  proposalHash: Sha256Schema,
  projectId: ProjectIdSchema,
  driveId: DriveIdSchema,
  driveName: z.string(),
  renames: z.array(RenameItemSchema),
});
export type RenameProposal = z.infer<typeof RenameProposalSchema>;

export const ApproveRenameRequestSchema = z.object({ proposalHash: Sha256Schema });
export type ApproveRenameRequest = z.input<typeof ApproveRenameRequestSchema>;

export const RenameResultSchema = z.object({
  done: CountSchema,
  failed: z.array(
    z.object({ from: z.string(), to: z.string(), code: z.string(), message: z.string() }),
  ),
  mhlGeneration: z.string().nullable(),
});
export type RenameResult = z.infer<typeof RenameResultSchema>;
