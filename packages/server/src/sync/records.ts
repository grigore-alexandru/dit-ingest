import nodePath from 'node:path';
import type { DriveId, FileHash, WriteGuard } from '@dit/shared';
import type { Clock } from '../clock/index.js';
import { DitError } from '../errors/index.js';
import {
  readHistory,
  writeGeneration,
  type MhlCreator,
  type MhlEntry,
  type WriteGenerationResult,
} from '../mhl/index.js';
import { foldKey } from '../naming/index.js';
import { registryPathKey, toRegistryPath, type DriveRegistry } from '../registry/index.js';
import { expectedFromHistory } from '../verify/manifest.js';
import { matchAny, PROJECT_TREE_IGNORE } from '../verify/walk.js';

// ---- drive registry updates (paths relative to the drive root) ----

/** Moves the destination row of `oldRel` to `newRel`, keeping its verified status and date. */
export function recordMove(
  reg: DriveRegistry | null,
  driveId: DriveId,
  oldRel: string,
  newRel: string,
): void {
  if (reg === null) return;
  const to = toRegistryPath(newRel);
  try {
    reg.withBatch(() =>
      reg.database.db
        .prepare(
          `UPDATE file_destinations SET rel_path = ?, rel_path_key = ?, status_at = ? WHERE drive_id = ? AND rel_path_key = ?`,
        )
        .run(to, registryPathKey(to), reg.database.nowUtcIso(), driveId, registryPathKey(oldRel)),
    );
  } catch (e) {
    if ((e as { code?: unknown }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw new DitError('NAME_COLLISION', 'Registry path already taken', { newRel }, { cause: e });
    }
    throw e;
  }
}

/** Moves every row below folder `oldPrefix` to `newPrefix` (project folder rename). */
export function recordPrefixMove(
  reg: DriveRegistry | null,
  driveId: DriveId,
  oldPrefix: string,
  newPrefix: string,
): void {
  if (reg === null) return;
  const rows = reg.database.db
    .prepare('SELECT rel_path FROM file_destinations WHERE drive_id = ? AND rel_path IS NOT NULL')
    .all(driveId) as { rel_path: string }[];
  const p = `${foldKey(oldPrefix)}/`;
  reg.withBatch(() => {
    for (const r of rows) {
      if (foldKey(r.rel_path).startsWith(p))
        recordMove(reg, driveId, r.rel_path, `${newPrefix}/${r.rel_path.slice(p.length)}`);
    }
  });
}

/** A quarantined copy keeps its row (status Excluded) pointing at the quarantine path. */
export function recordQuarantined(
  reg: DriveRegistry | null,
  driveId: DriveId,
  rel: string,
  quarantineRel: string,
): void {
  if (reg === null) return;
  const occ = reg.files.findOccupant(driveId, rel);
  if (occ) reg.files.setDestinationStatus(occ.file.fileId, driveId, 'Excluded', quarantineRel);
}

/**
 * Records a copy verified by the copy engine on `driveId`. Origin data comes from the source drive's
 * registry when it knows the file; otherwise the source drive path is kept as origin.
 */
export function recordVerifiedCopy(
  reg: DriveRegistry | null,
  driveId: DriveId,
  rel: string,
  hash: FileHash,
  sizeBytes: number,
  source: { reg: DriveRegistry | null; driveId: DriveId; rel: string },
): void {
  if (reg === null) return;
  reg.withBatch(() => {
    const occ = reg.files.findOccupant(driveId, rel);
    if (occ?.file.hash === hash) {
      reg.files.markVerified(occ.file.fileId, driveId, rel, hash);
      return;
    }
    const origin = source.reg?.files.findOccupant(source.driveId, source.rel)?.file;
    const rec = reg.files.insert({
      hash,
      size: sizeBytes,
      originalCardPath: origin?.originalCardPath ?? source.rel,
      originalName: origin?.originalName ?? nodePath.posix.basename(source.rel),
      cardId: origin?.cardId ?? null,
      cardGeneration: origin?.cardGeneration ?? null,
      cameraSerial: origin?.cameraSerial ?? null,
      originalTime: origin?.originalTime ?? null,
      correctedTimeUtc: origin?.correctedTimeUtc ?? null,
      timeSource: origin?.timeSource ?? null,
      timeConfidence: origin?.timeConfidence ?? null,
      projectId: origin?.projectId ?? null,
      sessionId: null,
    });
    reg.files.markVerified(rec.fileId, driveId, rel, hash);
  });
}

// ---- ASC MHL ----

export interface FinalFile {
  relPath: string;
  sizeBytes: number;
  mtimeMs: number;
  hash: FileHash;
}

/**
 * Appends one generation recording how the project changed vs its history: files at a new path with a
 * known hash whose old path vanished → `verified` + `previousPath` (rename/move, ASC MHL §5.4); unknown
 * files → `original`. Unchanged files are not repeated. Returns null when nothing changed or the chain is
 * broken (never appends to a broken chain).
 */
export async function appendProjectGeneration(input: {
  projectRoot: string;
  files: FinalFile[];
  received: boolean;
  creator: MhlCreator;
  guard: WriteGuard;
  clock: Clock;
}): Promise<WriteGenerationResult | null> {
  const history = await readHistory(input.projectRoot);
  if (!history.chain.ok) return null;
  const known = expectedFromHistory(history);
  const present = new Set(input.files.map((f) => foldKey(f.relPath)));
  const vanished = new Map<string, string[]>();
  for (const [k, v] of known) {
    if (!present.has(k) && v.hash !== null)
      vanished.set(v.hash, [...(vanished.get(v.hash) ?? []), v.relPath]);
  }
  const ignore = [...PROJECT_TREE_IGNORE];
  const entries: MhlEntry[] = [];
  const now = input.clock.nowUtcIso();
  for (const f of input.files) {
    if (f.relPath.split('/').some((s) => matchAny(s, ignore) !== null)) continue;
    const k = known.get(foldKey(f.relPath));
    if (k?.hash === f.hash) continue;
    const prev = k === undefined ? vanished.get(f.hash)?.shift() : undefined;
    entries.push({
      relPath: f.relPath,
      sizeBytes: f.sizeBytes,
      mtimeUtc: new Date(f.mtimeMs).toISOString(),
      xxh128: f.hash,
      action: prev === undefined ? 'original' : 'verified',
      hashDateUtc: now,
      ...(prev === undefined ? {} : { previousPath: prev }),
    });
  }
  if (entries.length === 0) return null;
  return writeGeneration({
    projectRoot: input.projectRoot,
    entries,
    creator: input.creator,
    process: input.received ? 'transfer' : 'in-place',
    ignore: [],
    nowUtc: now,
    guard: input.guard,
  });
}
