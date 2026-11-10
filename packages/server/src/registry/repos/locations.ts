import {
  FILE_STATUSES,
  type DriveId,
  type FileHash,
  type FileLocation,
  type FileStatus,
  type IsoUtc,
} from '@dit/shared';
import { DitError } from '../../errors/index.js';
import type { RegistryDatabase } from '../database.js';
import { registryPathKey, toRegistryPath } from '../paths.js';
import { assertFileHash, assertSize } from '../validate.js';

interface LocationRow {
  hash: string;
  size: number;
  drive_id: string;
  rel_path: string;
  status: string;
  updated_at: string;
}

function fromRow(r: LocationRow): FileLocation {
  return {
    hash: r.hash as FileHash,
    size: r.size,
    driveId: r.drive_id as DriveId,
    relPath: r.rel_path,
    status: r.status as FileStatus,
    updatedAt: r.updated_at as IsoUtc,
  };
}

/** Catalog index hash → locations (drive + relative path + status). */
export class LocationsRepo {
  readonly #rdb: RegistryDatabase;

  constructor(rdb: RegistryDatabase) {
    this.#rdb = rdb;
  }

  /** Inserts or replaces the entry of (driveId, relPath); paths compare case-insensitively. */
  upsert(loc: Omit<FileLocation, 'updatedAt'>): void {
    assertFileHash(loc.hash);
    assertSize(loc.size);
    if (!(FILE_STATUSES as readonly string[]).includes(loc.status)) {
      throw new DitError('INVALID_INPUT', `Unknown file status ${loc.status}`, {
        status: loc.status,
      });
    }
    const relPath = toRegistryPath(loc.relPath);
    const now = this.#rdb.nowUtcIso();
    this.#rdb.withBatch(() =>
      this.#rdb.db
        .prepare(
          `INSERT INTO locations (hash, size, drive_id, rel_path, rel_path_key, status, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (drive_id, rel_path_key) DO UPDATE SET hash = excluded.hash, size = excluded.size,
             rel_path = excluded.rel_path, status = excluded.status, updated_at = excluded.updated_at`,
        )
        .run(loc.hash, loc.size, loc.driveId, relPath, registryPathKey(relPath), loc.status, now),
    );
  }

  /** Removes the index entry (the file itself is never touched). Returns true when an entry existed. */
  remove(driveId: DriveId, relPath: string): boolean {
    return this.#rdb.withBatch(
      () =>
        this.#rdb.db
          .prepare('DELETE FROM locations WHERE drive_id = ? AND rel_path_key = ?')
          .run(driveId, registryPathKey(relPath)).changes > 0,
    );
  }

  findByHash(hash: string): FileLocation[] {
    return (
      this.#rdb.db
        .prepare('SELECT * FROM locations WHERE hash = ? ORDER BY drive_id, rel_path')
        .all(hash) as LocationRow[]
    ).map(fromRow);
  }

  listByDrive(driveId: DriveId): FileLocation[] {
    return (
      this.#rdb.db
        .prepare('SELECT * FROM locations WHERE drive_id = ? ORDER BY rel_path')
        .all(driveId) as LocationRow[]
    ).map(fromRow);
  }

  /**
   * Number of distinct physical drives holding `hash` as Verified (G7). Drives sharing a
   * `physicalDiskKey` (partitions of one disk) count once; a drive without a key counts as itself.
   */
  verifiedPhysicalCopies(hash: string): number {
    const row = this.#rdb.db
      .prepare(
        `SELECT COUNT(DISTINCT COALESCE('disk:' || d.physical_disk_key, 'drive:' || d.drive_id)) AS n
         FROM locations l JOIN drives d ON d.drive_id = l.drive_id
         WHERE l.hash = ? AND l.status = 'Verified'`,
      )
      .get(hash) as { n: number };
    return row.n;
  }
}
