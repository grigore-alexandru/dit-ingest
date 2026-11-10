import type { DriveId, FileHash } from '@dit/shared';
import { foldKey } from '../naming/index.js';
import type { DriveRegistry } from '../registry/index.js';

export interface VerifiedCopy {
  fileId: number;
  /** Relative to the drive root. */
  relPath: string;
  hash: FileHash;
  sizeBytes: number;
}

interface Row {
  file_id: number;
  rel_path: string;
  hash: string;
  size: number;
}

/**
 * Verified copies recorded on `driveId` in a drive registry, optionally only below `prefix`
 * (a folder relative to the drive root; compared case-insensitively).
 */
export function listVerifiedCopies(
  registry: DriveRegistry,
  driveId: DriveId,
  prefix?: string,
): VerifiedCopy[] {
  const rows = registry.database.db
    .prepare(
      `SELECT d.file_id, d.rel_path, f.hash, f.size FROM file_destinations d JOIN files f ON f.file_id = d.file_id
       WHERE d.drive_id = ? AND d.status = 'Verified' AND d.rel_path IS NOT NULL ORDER BY d.rel_path`,
    )
    .all(driveId) as Row[];
  const p = prefix === undefined || prefix === '' ? null : `${foldKey(prefix)}/`;
  return rows
    .filter((r) => p === null || foldKey(r.rel_path).startsWith(p))
    .map((r) => ({
      fileId: r.file_id,
      relPath: r.rel_path,
      hash: r.hash as FileHash,
      sizeBytes: r.size,
    }));
}

/** Verified copies of `hash` on `driveId`. */
export function findVerifiedByHash(
  registry: DriveRegistry,
  driveId: DriveId,
  hash: string,
): VerifiedCopy[] {
  const rows = registry.database.db
    .prepare(
      `SELECT d.file_id, d.rel_path, f.hash, f.size FROM file_destinations d JOIN files f ON f.file_id = d.file_id
       WHERE d.drive_id = ? AND d.status = 'Verified' AND d.rel_path IS NOT NULL AND f.hash = ? ORDER BY d.rel_path`,
    )
    .all(driveId, hash) as Row[];
  return rows.map((r) => ({
    fileId: r.file_id,
    relPath: r.rel_path,
    hash: r.hash as FileHash,
    sizeBytes: r.size,
  }));
}

/** Reads a value of the registry `meta` table. */
export function readMeta(registry: DriveRegistry, key: string): string | null {
  const row = registry.database.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    { value: string } | undefined;
  return row?.value ?? null;
}

/** Writes a value of the registry `meta` table (durable transaction, write-guarded). */
export function writeMeta(registry: DriveRegistry, key: string, value: string): void {
  registry.withBatch(() =>
    registry.database.db
      .prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value),
  );
}
