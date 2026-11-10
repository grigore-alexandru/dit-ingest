import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type { WriteGuard } from '@dit/shared';
import { DitError } from '../errors/index.js';
import { foldKey, withCollisionSuffix } from '../naming/index.js';
import { loadNativeOs, type NativeOs } from '../platform/ffi/index.js';

// ---- copy-engine contract (built in parallel; structurally identical) ----
export interface CopyItem {
  itemId: string;
  sourceAbsPath: string;
  sourceRelPath: string;
  sizeBytes: number;
  mtimeMs: number;
  targets: { destinationId: string; destRoot: string; relPath: string }[];
  groupId?: string;
}
export interface CopyPlanInput {
  planId: string;
  planHash: string;
  sessionId: string;
  items: CopyItem[];
  destinations: {
    destinationId: string;
    root: string;
    physicalDiskKey: string | null;
    deviceKind: string;
  }[];
  mode: 'auto' | 'parallel' | 'cascade';
}
export interface VerifiedRecord {
  itemId: string;
  destinationId: string;
  relPath: string;
  xxh128: string;
  sizeBytes: number;
  verifiedAtUtc: string;
  sourceRelPath: string;
  collisionSuffixed: boolean;
  cacheBypassed: boolean;
}
export interface CopyRunResult {
  verified: VerifiedRecord[];
  failed: { itemId: string; destinationId: string; code: string }[];
}
export type RunCopy = (input: CopyPlanInput) => Promise<CopyRunResult>;

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** True when a sibling with the same case-insensitive NFC name exists. */
export async function nameTaken(absPath: string): Promise<boolean> {
  try {
    const names = await fs.readdir(nodePath.dirname(absPath));
    const k = foldKey(nodePath.basename(absPath));
    return names.some((n) => foldKey(n) === k);
  } catch {
    return false;
  }
}

/** First free path among `p`, `p_1`, … (G2). */
export async function freePath(absPath: string): Promise<string> {
  for (let n = 0; n < 100_000; n++) {
    const c = nodePath.join(
      nodePath.dirname(absPath),
      withCollisionSuffix(nodePath.basename(absPath), n),
    );
    if (!(await nameTaken(c))) return c;
  }
  throw new DitError('NAME_COLLISION', 'No free name', { path: absPath });
}

export async function mkdirGuarded(dir: string, guard: WriteGuard): Promise<void> {
  guard.assertWritable(dir);
  await fs.mkdir(dir, { recursive: true });
}

/**
 * Same-volume move that never replaces an existing target (G2). A cross-volume move fails
 * (EXDEV → INVALID_INPUT): moves never silently turn into copies.
 */
export async function moveNoReplace(
  from: string,
  to: string,
  guard: WriteGuard,
  os: NativeOs = loadNativeOs(),
): Promise<void> {
  guard.assertWritable(from);
  guard.assertWritable(to);
  await mkdirGuarded(nodePath.dirname(to), guard);
  if (await nameTaken(to)) {
    throw new DitError('NAME_COLLISION', 'Move target already exists', { from, to });
  }
  try {
    if (os.capabilities().renameNoReplace) os.renameNoReplace(from, to);
    else await fs.rename(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EXDEV') {
      throw new DitError(
        'INVALID_INPUT',
        'Move across volumes refused (would be a copy)',
        { from, to },
        { cause: e },
      );
    }
    throw e;
  }
}

/** Removes now-empty directories from `dir` up to (not including) `stop`. Never removes content. */
export async function pruneEmptyDirs(dir: string, stop: string, guard: WriteGuard): Promise<void> {
  let d = dir;
  while (d.startsWith(stop + nodePath.sep) && d !== stop) {
    try {
      if ((await fs.readdir(d)).length > 0) return;
      guard.assertWritable(d);
      await fs.rmdir(d);
    } catch {
      return;
    }
    d = nodePath.dirname(d);
  }
}

/** Writes our own JSON file atomically (tmp + fsync + rename). */
export async function writeJsonAtomic(p: string, value: unknown, guard: WriteGuard): Promise<void> {
  const tmp = `${p}.~tmp`;
  guard.assertWritable(tmp);
  guard.assertWritable(p);
  await fs.mkdir(nodePath.dirname(p), { recursive: true });
  const fh = await fs.open(tmp, 'w');
  try {
    await fh.writeFile(JSON.stringify(value, null, 2), 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmp, p);
}
