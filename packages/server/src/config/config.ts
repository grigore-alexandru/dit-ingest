import fs from 'node:fs/promises';
import nodePath from 'node:path';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { DitError } from '../errors/index.js';
import type { AppPaths } from './app-paths.js';
import { ConfigSchema, type AppConfig } from './schema.js';

export const DEFAULT_CONFIG: AppConfig = ConfigSchema.parse({});

function invalidConfig(file: string, issues: z.ZodIssue[]): DitError {
  const summary = issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
  return new DitError('INVALID_INPUT', `Invalid configuration in ${file}: ${summary}`, {
    file,
    issues,
  });
}

/**
 * Loads the config. A missing file is created with defaults. An unreadable or invalid file
 * throws INVALID_INPUT and is left untouched: the config is never silently reset.
 */
export async function loadConfig(paths: AppPaths): Promise<AppConfig> {
  let raw: string;
  try {
    raw = await fs.readFile(paths.configFile, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      const cfg = structuredClone(DEFAULT_CONFIG);
      await saveConfig(paths, cfg);
      return cfg;
    }
    throw new DitError(
      'READ_ERROR',
      `Cannot read configuration ${paths.configFile}`,
      { file: paths.configFile },
      { cause: err },
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new DitError(
      'INVALID_INPUT',
      `Configuration ${paths.configFile} is not valid JSON`,
      { file: paths.configFile },
      { cause: err },
    );
  }

  const parsed = ConfigSchema.safeParse(json);
  if (!parsed.success) throw invalidConfig(paths.configFile, parsed.error.issues);
  return parsed.data;
}

/** Validates then writes atomically: temp file in the same directory, fsync, rename over the target. */
export async function saveConfig(paths: AppPaths, cfg: AppConfig): Promise<void> {
  const parsed = ConfigSchema.safeParse(cfg);
  if (!parsed.success) throw invalidConfig(paths.configFile, parsed.error.issues);

  await fs.mkdir(nodePath.dirname(paths.configFile), { recursive: true });
  const tmp = `${paths.configFile}.${randomUUID()}.tmp`;
  const handle = await fs.open(tmp, 'w');
  try {
    await handle.writeFile(`${JSON.stringify(parsed.data, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(tmp, paths.configFile);
}
