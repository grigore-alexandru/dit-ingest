import nodePath from 'node:path';
import type { DriveId, WriteGuard } from '@dit/shared';
import type { Clock } from '../clock/index.js';
import { DitError } from '../errors/index.js';
import type { BackupInfo } from './backups.js';
import { RegistryDatabase, type Migration } from './database.js';
import { CardObservationsRepo } from './repos/card-observations.js';
import { FilesRepo } from './repos/files.js';
import { SessionsRepo } from './repos/sessions.js';
import { DRIVE_MIGRATIONS } from './schema.js';

export const DIT_DIR = '_DIT';
export const DRIVE_REGISTRY_FILE = 'registry.sqlite';
export const REGISTRY_BACKUPS_DIR = 'registry-backups';

export interface DriveRegistryLocation {
  dbPath: string;
  backupDir: string;
  backupPrefix: string;
}

export interface DriveRegistryTarget {
  driveRoot: string;
  driveId: DriveId;
  /** Network destinations keep their registry locally (SQLite locking over SMB/NFS is unreliable). */
  isNetwork: boolean;
  /** `AppPaths.localRegistriesDir`; required when `isNetwork`. */
  localRegistriesDir?: string;
}

/**
 * Local/external drive: `<driveRoot>/_DIT/registry.sqlite` with backups in `_DIT/registry-backups/`.
 * Network destination: `<localRegistriesDir>/<driveId>.sqlite` with backups in
 * `<localRegistriesDir>/registry-backups/` (prefix = driveId).
 */
export function resolveDriveRegistryLocation(t: DriveRegistryTarget): DriveRegistryLocation {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/u.test(t.driveId)) {
    throw new DitError('INVALID_INPUT', `Invalid drive id "${t.driveId}"`, { driveId: t.driveId });
  }
  if (t.isNetwork) {
    if (t.localRegistriesDir === undefined || t.localRegistriesDir === '') {
      throw new DitError('INVALID_INPUT', 'Network destinations need localRegistriesDir', {
        driveId: t.driveId,
      });
    }
    return {
      dbPath: nodePath.join(t.localRegistriesDir, `${t.driveId}.sqlite`),
      backupDir: nodePath.join(t.localRegistriesDir, REGISTRY_BACKUPS_DIR),
      backupPrefix: t.driveId,
    };
  }
  const dit = nodePath.join(t.driveRoot, DIT_DIR);
  return {
    dbPath: nodePath.join(dit, DRIVE_REGISTRY_FILE),
    backupDir: nodePath.join(dit, REGISTRY_BACKUPS_DIR),
    backupPrefix: 'registry',
  };
}

export interface OpenDriveRegistryOptions extends DriveRegistryTarget {
  guard: WriteGuard;
  clock: Clock;
  platform?: NodeJS.Platform;
  /** Tests only: replaces the built-in migrations. */
  migrations?: readonly Migration[];
}

/** Registry of one destination drive; paths are relative to the drive root ('/', NFC). */
export class DriveRegistry {
  readonly driveId: DriveId;
  readonly database: RegistryDatabase;
  readonly files: FilesRepo;
  readonly sessions: SessionsRepo;
  readonly cardObservations: CardObservationsRepo;

  private constructor(driveId: DriveId, database: RegistryDatabase) {
    this.driveId = driveId;
    this.database = database;
    this.files = new FilesRepo(database);
    this.sessions = new SessionsRepo(database);
    this.cardObservations = new CardObservationsRepo(database);
  }

  /** Opens (creating and migrating as needed). A registry belonging to another drive id is refused. */
  static open(opts: OpenDriveRegistryOptions): DriveRegistry {
    const loc = resolveDriveRegistryLocation(opts);
    const database = RegistryDatabase.open({
      path: loc.dbPath,
      backupDir: loc.backupDir,
      backupPrefix: loc.backupPrefix,
      migrations: opts.migrations ?? DRIVE_MIGRATIONS,
      guard: opts.guard,
      clock: opts.clock,
      ...(opts.platform === undefined ? {} : { platform: opts.platform }),
    });
    try {
      const row = database.db.prepare("SELECT value FROM meta WHERE key = 'drive_id'").get() as
        { value: string } | undefined;
      if (row === undefined) {
        database.withBatch(() => {
          database.db
            .prepare("INSERT INTO meta (key, value) VALUES ('drive_id', ?)")
            .run(opts.driveId);
          database.db
            .prepare("INSERT INTO meta (key, value) VALUES ('created_at', ?)")
            .run(database.nowUtcIso());
        });
      } else if (row.value !== opts.driveId) {
        throw new DitError('INVALID_INPUT', 'Registry belongs to a different drive', {
          reason: 'registry-drive-mismatch',
          path: loc.dbPath,
          expected: opts.driveId,
          found: row.value,
        });
      }
    } catch (err) {
      database.close();
      throw err;
    }
    return new DriveRegistry(opts.driveId, database);
  }

  withBatch<T>(fn: () => T): T {
    return this.database.withBatch(fn);
  }

  createBackup(reason: string): BackupInfo {
    return this.database.createBackup(reason);
  }

  close(): void {
    this.database.close();
  }
}
