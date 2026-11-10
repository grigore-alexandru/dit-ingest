import { z } from 'zod';

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

const positiveInt = z.number().int().positive();
const nonNegativeInt = z.number().int().nonnegative();

const dayCutoff = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM (24-hour)');

const server = z
  .object({
    port: z.number().int().min(1).max(65535).default(47811),
  })
  .strict();

const copy = z
  .object({
    blockSizeBytes: z
      .number()
      .int()
      .min(8 * MIB)
      .max(16 * MIB)
      .default(8 * MIB),
    blocksInFlight: positiveInt.default(4),
    smallFileThresholdBytes: positiveInt.default(8 * MIB),
    smallFileParallelism: z.number().int().min(2).max(4).default(3),
    batchFiles: positiveInt.default(50),
    batchMs: positiveInt.default(2000),
    readRetryDelaysMs: z.array(nonNegativeInt).default([250, 1000, 4000]),
    fallbackBlockSizes: z.array(positiveInt).default([1 * MIB, 64 * KIB]),
    verifyRetries: nonNegativeInt.default(2),
    suspendAfterConsecutiveFailures: positiveInt.default(3),
    alsoMd5: z.boolean().default(false),
    paranoid: z.boolean().default(false),
    strict: z.boolean().default(false),
    cascade: z.enum(['auto', 'parallel', 'cascade']).default('auto'),
  })
  .strict();

const safety = z
  .object({
    requiredCopies: positiveInt.default(2),
    quarantineRetentionDays: positiveInt.default(30),
    spaceMarginRatio: z.number().min(0).max(1).default(0.02),
    spaceMarginMinBytes: nonNegativeInt.default(2 * GIB),
  })
  .strict();

const naming = z
  .object({
    dayCutoff: dayCutoff.default('04:00'),
    renameFiles: z.boolean().default(true),
    pathWarnLength: positiveInt.default(240),
  })
  .strict();

const categories = z
  .object({
    skipProxies: z.boolean().default(true),
    skipJpegWhenRaw: z.boolean().default(false),
    audioCategory: z.boolean().default(true),
  })
  .strict();

const health = z
  .object({
    reminderDays: z.number().int().min(90).max(180).default(90),
  })
  .strict();

const ui = z
  .object({
    progressHz: z.number().int().min(1).max(10).default(10),
  })
  .strict();

/** Every section and field has a default, so a partial file is completed; unknown keys are rejected. */
export const ConfigSchema = z
  .object({
    server: server.default({}),
    copy: copy.default({}),
    safety: safety.default({}),
    naming: naming.default({}),
    categories: categories.default({}),
    health: health.default({}),
    ui: ui.default({}),
  })
  .strict();

export type AppConfig = z.output<typeof ConfigSchema>;
