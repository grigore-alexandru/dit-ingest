import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import type { DriveFile, DriveId, IsoUtc, VolumeInfo } from '@dit/shared';
import { z } from 'zod';
import { DitError } from '../errors/index.js';
import type { WriteGuard } from './write-guard.js';

export const DIT_DIR = '_DIT';
export const DRIVE_FILE = 'drive.json';

const driveFileSchema = z.object({
  schema: z.literal(1),
  driveId: z.string().uuid(),
  volumeUuid: z.string().nullable(),
  name: z.string().min(1),
  createdAt: z.string().datetime(),
});

export function driveFilePath(root: string): string {
  return nodePath.join(root, DIT_DIR, DRIVE_FILE);
}

/** Validates drive.json content; throws `INVALID_INPUT` on anything unexpected. */
export function parseDriveFile(text: string, where = DRIVE_FILE): DriveFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw new DitError('INVALID_INPUT', `${where} is not valid JSON`, { path: where }, { cause });
  }
  const r = driveFileSchema.safeParse(raw);
  if (!r.success)
    throw new DitError('INVALID_INPUT', `${where} is not a valid drive file`, {
      path: where,
      issues: r.error.issues.slice(0, 5),
    });
  return { ...r.data, driveId: r.data.driveId as DriveId, createdAt: r.data.createdAt as IsoUtc };
}

/** Reads `<root>/_DIT/drive.json` (read-only). Null when absent; `INVALID_INPUT` when corrupt. */
export async function readDriveFile(root: string): Promise<DriveFile | null> {
  const p = driveFilePath(root);
  let text: string;
  try {
    text = await fs.promises.readFile(p, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  return parseDriveFile(text, p);
}

export interface DriveFileWriteDeps {
  guard: WriteGuard;
  nowIso: () => string;
  newId?: () => string;
}

async function fsyncDir(dir: string): Promise<void> {
  // Directory fsync is unsupported on Windows (EPERM/EISDIR); the rename is still atomic there.
  try {
    const h = await fs.promises.open(dir, 'r');
    try {
      await h.sync();
    } finally {
      await h.close();
    }
  } catch {
    /* best effort */
  }
}

/** Temp file + fsync + rename in the same directory. `replace=false` refuses an existing target. */
async function writeAtomically(
  target: string,
  content: string,
  replace: boolean,
  guard: WriteGuard,
): Promise<void> {
  const dir = nodePath.dirname(target);
  guard.assertWritable(dir);
  guard.assertWritable(target);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmp = nodePath.join(dir, `.${DRIVE_FILE}.${randomUUID()}.tmp`);
  guard.assertWritable(tmp);
  const h = await fs.promises.open(tmp, 'wx');
  try {
    await h.writeFile(content, 'utf8');
    await h.sync();
  } finally {
    await h.close();
  }
  try {
    if (
      !replace &&
      (await fs.promises.stat(target).then(
        () => true,
        () => false,
      ))
    ) {
      throw new DitError('NAME_COLLISION', 'This drive already has a drive.json', { path: target });
    }
    await fs.promises.rename(tmp, target);
  } catch (e) {
    await fs.promises.unlink(tmp).catch(() => undefined);
    throw e;
  }
  await fsyncDir(dir);
}

/**
 * Creates `<root>/_DIT/drive.json` on a destination (never on a source: the guard throws first).
 * Refuses to replace an existing file (that would orphan the drive's registry).
 */
export async function createDriveFile(
  root: string,
  input: { name: string; volume: Pick<VolumeInfo, 'volumeUuid'> },
  deps: DriveFileWriteDeps,
): Promise<DriveFile> {
  const name = input.name.trim();
  if (name === '') throw new DitError('INVALID_INPUT', 'A drive name is required', {});
  const file: DriveFile = {
    schema: 1,
    driveId: (deps.newId ?? randomUUID)() as DriveId,
    volumeUuid: input.volume.volumeUuid?.toUpperCase() ?? null,
    name,
    createdAt: deps.nowIso() as IsoUtc,
  };
  await writeAtomically(
    driveFilePath(root),
    `${JSON.stringify(file, null, 2)}\n`,
    false,
    deps.guard,
  );
  return file;
}

/**
 * After the user confirms a detected clone: gives this drive a new id (keeping its name) and
 * records its current volume UUID. Replaces drive.json atomically.
 */
export async function regenerateDriveId(
  root: string,
  volume: Pick<VolumeInfo, 'volumeUuid'>,
  deps: DriveFileWriteDeps,
): Promise<DriveFile> {
  const current = await readDriveFile(root);
  if (current === null) throw new DitError('NOT_FOUND', 'No drive.json on this drive', { root });
  const file: DriveFile = {
    ...current,
    driveId: (deps.newId ?? randomUUID)() as DriveId,
    volumeUuid: volume.volumeUuid?.toUpperCase() ?? null,
    createdAt: deps.nowIso() as IsoUtc,
  };
  await writeAtomically(
    driveFilePath(root),
    `${JSON.stringify(file, null, 2)}\n`,
    true,
    deps.guard,
  );
  return file;
}

export interface ConnectedDrive {
  volume: Pick<VolumeInfo, 'volumeKey' | 'volumeUuid'>;
  drive: DriveFile;
}

export interface DriveClone {
  driveId: DriveId;
  volumeKeys: string[];
  reason: 'both-connected' | 'volume-uuid-mismatch';
}

/**
 * Spec: "ID egal dar UUID de volum diferit, sau ambele conectate → clonă detectată".
 * A null volume UUID on either side (e.g. NTFS/FAT32 read on Windows) cannot prove a mismatch.
 */
export function detectDriveClones(connected: readonly ConnectedDrive[]): DriveClone[] {
  const out: DriveClone[] = [];
  const byId = new Map<DriveId, ConnectedDrive[]>();
  for (const c of connected) byId.set(c.drive.driveId, [...(byId.get(c.drive.driveId) ?? []), c]);
  for (const [driveId, list] of byId) {
    if (list.length > 1) {
      out.push({
        driveId,
        volumeKeys: list.map((c) => c.volume.volumeKey).sort(),
        reason: 'both-connected',
      });
      continue;
    }
    const only = list[0];
    const recorded = only?.drive.volumeUuid ?? null;
    const actual = only?.volume.volumeUuid ?? null;
    if (
      only !== undefined &&
      recorded !== null &&
      actual !== null &&
      recorded.toUpperCase() !== actual.toUpperCase()
    ) {
      out.push({ driveId, volumeKeys: [only.volume.volumeKey], reason: 'volume-uuid-mismatch' });
    }
  }
  return out;
}
