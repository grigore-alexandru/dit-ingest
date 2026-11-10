import type { FileHash } from '@dit/shared';
import { foldKey } from '../naming/index.js';
import { PATH_HOLDING_STATUSES, registryPathKey, type DriveRegistry } from '../registry/index.js';
import type { RegistryHit, RegistryView } from './types.js';

interface HitRow {
  file_id: number;
  hash: string;
  size: number;
  original_name: string;
  camera_serial: string | null;
  original_time: string | null;
  rel_path: string;
}

const HIT_SELECT = `SELECT f.file_id, f.hash, f.size, f.original_name, f.camera_serial, f.original_time, d.rel_path
  FROM files f JOIN file_destinations d ON d.file_id = f.file_id
  WHERE d.drive_id = ? AND d.status = 'Verified' AND d.rel_path IS NOT NULL`;
const HOLDING_SQL = PATH_HOLDING_STATUSES.map((s) => `'${s}'`).join(', ');

function hitFromRow(r: HitRow): RegistryHit {
  return {
    fileId: r.file_id,
    hash: r.hash as FileHash,
    size: r.size,
    originalName: r.original_name,
    cameraSerial: r.camera_serial,
    originalTime: r.original_time,
    relPath: r.rel_path,
  };
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/gu, (c) => `\\${c}`);
}

/** Read-only matching view over a drive registry (only SELECT statements). */
export function registryViewOf(registry: DriveRegistry): RegistryView {
  const db = registry.database.db;
  const driveId = registry.driveId;
  const bySize = db.prepare(`${HIT_SELECT} AND f.size = ? ORDER BY f.file_id`);
  const byHash = db.prepare(`${HIT_SELECT} AND f.hash = ? ORDER BY f.file_id`);
  const occupant = db.prepare(
    `SELECT f.hash, d.status FROM file_destinations d JOIN files f ON f.file_id = d.file_id
     WHERE d.drive_id = ? AND d.rel_path_key = ? AND d.status IN (${HOLDING_SQL})`,
  );
  const held = db.prepare(
    `SELECT rel_path_key FROM file_destinations
     WHERE drive_id = ? AND rel_path_key LIKE ? ESCAPE '\\' AND status IN (${HOLDING_SQL})`,
  );
  return {
    verifiedBySize: (size) => (bySize.all(driveId, size) as HitRow[]).map(hitFromRow),
    verifiedByHash: (hash) => (byHash.all(driveId, hash) as HitRow[]).map(hitFromRow),
    occupant: (relPath) => {
      const row = occupant.get(driveId, registryPathKey(relPath)) as
        { hash: string; status: string } | undefined;
      return row === undefined ? null : { hash: row.hash as FileHash, status: row.status };
    },
    heldPathKeys: (folderRelPath) =>
      (
        held.all(driveId, `${escapeLike(foldKey(folderRelPath))}/%`) as { rel_path_key: string }[]
      ).map((r) => r.rel_path_key),
  };
}
