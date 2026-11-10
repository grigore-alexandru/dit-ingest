import type { DriveId, IsoUtc, StoredDrive } from '@dit/shared';
import type { RegistryDatabase } from '../database.js';

interface DriveRow {
  drive_id: string;
  volume_uuid: string | null;
  name: string;
  physical_disk_key: string | null;
  is_network: number;
  created_at: string;
  last_seen_at: string;
}

function fromRow(r: DriveRow): StoredDrive {
  return {
    driveId: r.drive_id as DriveId,
    volumeUuid: r.volume_uuid,
    name: r.name,
    physicalDiskKey: r.physical_disk_key,
    isNetwork: r.is_network === 1,
    createdAt: r.created_at as IsoUtc,
    lastSeenAt: r.last_seen_at as IsoUtc,
  };
}

/** Every destination drive this computer has seen, keyed by drive.json id. */
export class DrivesRepo {
  readonly #rdb: RegistryDatabase;

  constructor(rdb: RegistryDatabase) {
    this.#rdb = rdb;
  }

  save(d: StoredDrive): void {
    this.#rdb.withBatch(() =>
      this.#rdb.db
        .prepare(
          `INSERT INTO drives (drive_id, volume_uuid, name, physical_disk_key, is_network, created_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (drive_id) DO UPDATE SET volume_uuid = excluded.volume_uuid, name = excluded.name,
             physical_disk_key = excluded.physical_disk_key, is_network = excluded.is_network,
             last_seen_at = excluded.last_seen_at`,
        )
        .run(
          d.driveId,
          d.volumeUuid,
          d.name,
          d.physicalDiskKey,
          d.isNetwork ? 1 : 0,
          d.createdAt,
          d.lastSeenAt,
        ),
    );
  }

  get(driveId: DriveId): StoredDrive | null {
    const row = this.#rdb.db.prepare('SELECT * FROM drives WHERE drive_id = ?').get(driveId) as
      DriveRow | undefined;
    return row === undefined ? null : fromRow(row);
  }

  list(): StoredDrive[] {
    return (
      this.#rdb.db.prepare('SELECT * FROM drives ORDER BY name, drive_id').all() as DriveRow[]
    ).map(fromRow);
  }

  findByVolumeUuid(volumeUuid: string): StoredDrive[] {
    return (
      this.#rdb.db
        .prepare('SELECT * FROM drives WHERE volume_uuid = ? ORDER BY drive_id')
        .all(volumeUuid) as DriveRow[]
    ).map(fromRow);
  }
}
