import {
  FILE_STATUSES,
  type CardId,
  type DriveId,
  type FileDestination,
  type FileHash,
  type FileRecord,
  type FileRecordInput,
  type FileStatus,
  type IsoUtc,
  type ProjectId,
  type SessionId,
  type TimeConfidence,
  type TimeSource,
} from '@dit/shared';
import { DitError } from '../../errors/index.js';
import { nfc } from '../../naming/index.js';
import type { RegistryDatabase } from '../database.js';
import { registryPathKey, toRegistryPath } from '../paths.js';
import { PATH_HOLDING_STATUSES } from '../schema.js';
import { assertFileHash, assertSize } from '../validate.js';

interface FileRow {
  file_id: number;
  hash: string;
  size: number;
  original_card_path: string;
  original_name: string;
  card_id: string | null;
  card_generation: number | null;
  camera_serial: string | null;
  original_time: string | null;
  corrected_time_utc: string | null;
  time_source: string | null;
  time_confidence: string | null;
  project_id: string | null;
  session_id: string | null;
  created_at: string;
}
interface DestinationRow {
  file_id: number;
  drive_id: string;
  rel_path: string | null;
  status: string;
  status_at: string;
  verified_at: string | null;
}

function fileFromRow(r: FileRow): FileRecord {
  return {
    fileId: r.file_id,
    hash: r.hash as FileHash,
    size: r.size,
    originalCardPath: r.original_card_path,
    originalName: r.original_name,
    cardId: r.card_id as CardId | null,
    cardGeneration: r.card_generation,
    cameraSerial: r.camera_serial,
    originalTime: r.original_time,
    correctedTimeUtc: r.corrected_time_utc as IsoUtc | null,
    timeSource: r.time_source as TimeSource | null,
    timeConfidence: r.time_confidence as TimeConfidence | null,
    projectId: r.project_id as ProjectId | null,
    sessionId: r.session_id as SessionId | null,
    createdAt: r.created_at as IsoUtc,
  };
}

function destFromRow(r: DestinationRow): FileDestination {
  return {
    fileId: r.file_id,
    driveId: r.drive_id as DriveId,
    relPath: r.rel_path,
    status: r.status as FileStatus,
    statusAt: r.status_at as IsoUtc,
    verifiedAt: r.verified_at as IsoUtc | null,
  };
}

const HOLDING_SQL = PATH_HOLDING_STATUSES.map((s) => `'${s}'`).join(', ');

/**
 * Files of a drive registry and their status on every destination drive. `Verified` is only
 * reachable through `markVerified`, which requires the destination hash to equal the source hash (G5).
 */
export class FilesRepo {
  readonly #rdb: RegistryDatabase;

  constructor(rdb: RegistryDatabase) {
    this.#rdb = rdb;
  }

  insert(input: FileRecordInput): FileRecord {
    assertFileHash(input.hash);
    assertSize(input.size);
    const originalCardPath = toRegistryPath(input.originalCardPath);
    const createdAt = this.#rdb.nowUtcIso();
    return this.#rdb.withBatch(() => {
      const res = this.#rdb.db
        .prepare(
          `INSERT INTO files (hash, size, original_card_path, original_name, card_id, card_generation, camera_serial,
             original_time, corrected_time_utc, time_source, time_confidence, project_id, session_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.hash,
          input.size,
          originalCardPath,
          nfc(input.originalName),
          input.cardId,
          input.cardGeneration,
          input.cameraSerial,
          input.originalTime,
          input.correctedTimeUtc,
          input.timeSource,
          input.timeConfidence,
          input.projectId,
          input.sessionId,
          createdAt,
        );
      const rec = this.get(Number(res.lastInsertRowid));
      if (rec === null) throw new DitError('INTERNAL', 'Inserted file row not found', {});
      return rec;
    });
  }

  get(fileId: number): FileRecord | null {
    const row = this.#rdb.db.prepare('SELECT * FROM files WHERE file_id = ?').get(fileId) as
      FileRow | undefined;
    return row === undefined ? null : fileFromRow(row);
  }

  findByHash(hash: string): FileRecord[] {
    return (
      this.#rdb.db
        .prepare('SELECT * FROM files WHERE hash = ? ORDER BY file_id')
        .all(hash) as FileRow[]
    ).map(fileFromRow);
  }

  findByOrigin(cardId: CardId, generation: number, originalCardPath: string): FileRecord[] {
    const rows = this.#rdb.db
      .prepare(
        'SELECT * FROM files WHERE card_id = ? AND card_generation = ? AND original_card_path = ? ORDER BY file_id',
      )
      .all(cardId, generation, toRegistryPath(originalCardPath)) as FileRow[];
    return rows.map(fileFromRow);
  }

  listBySession(sessionId: SessionId): FileRecord[] {
    return (
      this.#rdb.db
        .prepare('SELECT * FROM files WHERE session_id = ? ORDER BY file_id')
        .all(sessionId) as FileRow[]
    ).map(fileFromRow);
  }

  /**
   * Sets a non-Verified status of `fileId` on `driveId`. A path held by another file
   * (case-insensitive) throws NAME_COLLISION: nothing is ever overwritten.
   */
  setDestinationStatus(
    fileId: number,
    driveId: DriveId,
    status: FileStatus,
    relPath: string | null,
  ): FileDestination {
    if (!(FILE_STATUSES as readonly string[]).includes(status)) {
      throw new DitError('INVALID_INPUT', `Unknown file status ${status}`, { status });
    }
    if (status === 'Verified') {
      throw new DitError('INVALID_INPUT', 'Use markVerified to record a verified copy', {
        fileId,
        driveId,
      });
    }
    return this.#upsertDestination(fileId, driveId, status, relPath, null);
  }

  /** Records a verified copy; `destinationHash` (independent re-read) must equal the file's source hash. */
  markVerified(
    fileId: number,
    driveId: DriveId,
    relPath: string,
    destinationHash: string,
  ): FileDestination {
    const file = this.get(fileId);
    if (file === null)
      throw new DitError('NOT_FOUND', `Unknown file ${String(fileId)}`, { fileId });
    if (destinationHash !== file.hash) {
      throw new DitError('HASH_MISMATCH', 'Destination hash differs from source hash', {
        fileId,
        driveId,
        expected: file.hash,
        actual: destinationHash,
      });
    }
    return this.#upsertDestination(fileId, driveId, 'Verified', relPath, this.#rdb.nowUtcIso());
  }

  #upsertDestination(
    fileId: number,
    driveId: DriveId,
    status: FileStatus,
    relPath: string | null,
    verifiedAt: string | null,
  ): FileDestination {
    const path = relPath === null ? null : toRegistryPath(relPath);
    const key = path === null ? null : registryPathKey(path);
    const now = this.#rdb.nowUtcIso();
    try {
      return this.#rdb.withBatch(() => {
        this.#rdb.db
          .prepare(
            `INSERT INTO file_destinations (file_id, drive_id, rel_path, rel_path_key, status, status_at, verified_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (file_id, drive_id) DO UPDATE SET
               rel_path = excluded.rel_path, rel_path_key = excluded.rel_path_key, status = excluded.status,
               status_at = excluded.status_at, verified_at = excluded.verified_at`,
          )
          .run(fileId, driveId, path, key, status, now, verifiedAt);
        const row = this.#rdb.db
          .prepare('SELECT * FROM file_destinations WHERE file_id = ? AND drive_id = ?')
          .get(fileId, driveId) as DestinationRow;
        return destFromRow(row);
      });
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new DitError(
          'NAME_COLLISION',
          `Destination path already taken: ${path ?? ''}`,
          { driveId, relPath: path, fileId },
          { cause: err },
        );
      }
      if (code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
        throw new DitError(
          'NOT_FOUND',
          `Unknown file ${String(fileId)}`,
          { fileId },
          { cause: err },
        );
      }
      throw err;
    }
  }

  getDestinations(fileId: number): FileDestination[] {
    const rows = this.#rdb.db
      .prepare('SELECT * FROM file_destinations WHERE file_id = ? ORDER BY drive_id')
      .all(fileId) as DestinationRow[];
    return rows.map(destFromRow);
  }

  /** The file holding `relPath` on `driveId` (case-insensitive, NFC), if any. */
  findOccupant(
    driveId: DriveId,
    relPath: string,
  ): { file: FileRecord; destination: FileDestination } | null {
    const row = this.#rdb.db
      .prepare(
        `SELECT * FROM file_destinations WHERE drive_id = ? AND rel_path_key = ? AND status IN (${HOLDING_SQL})`,
      )
      .get(driveId, registryPathKey(relPath)) as DestinationRow | undefined;
    if (row === undefined) return null;
    const file = this.get(row.file_id);
    return file === null ? null : { file, destination: destFromRow(row) };
  }

  countByStatus(driveId: DriveId): Record<FileStatus, number> {
    const counts = Object.fromEntries(FILE_STATUSES.map((s) => [s, 0])) as Record<
      FileStatus,
      number
    >;
    const rows = this.#rdb.db
      .prepare(
        'SELECT status, COUNT(*) AS n FROM file_destinations WHERE drive_id = ? GROUP BY status',
      )
      .all(driveId) as { status: FileStatus; n: number }[];
    for (const r of rows) counts[r.status] = r.n;
    return counts;
  }
}
