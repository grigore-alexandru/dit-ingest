import nodePath from 'node:path';
import type {
  CardFingerprint,
  CardId,
  DriveId,
  IdentityStore,
  IsoUtc,
  StoredCard,
  StoredDrive,
  WriteGuard,
} from '@dit/shared';
import type { Clock } from '../clock/index.js';
import type { BackupInfo } from './backups.js';
import { RegistryDatabase, type Migration } from './database.js';
import { CardsRepo } from './repos/cards.js';
import { DrivesRepo } from './repos/drives.js';
import { LocationsRepo } from './repos/locations.js';
import { ProjectsRepo } from './repos/projects.js';
import { SessionsRepo } from './repos/sessions.js';
import { CATALOG_MIGRATIONS } from './schema.js';

function settle<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
}

/** `IdentityStore` backed by the global catalog. */
export class CatalogIdentityStore implements IdentityStore {
  readonly #cards: CardsRepo;
  readonly #drives: DrivesRepo;

  constructor(cards: CardsRepo, drives: DrivesRepo) {
    this.#cards = cards;
    this.#drives = drives;
  }

  findCardsByFingerprint(fp: CardFingerprint): Promise<StoredCard[]> {
    return settle(() => this.#cards.findByFingerprint(fp));
  }

  saveCard(card: StoredCard): Promise<void> {
    return settle(() => {
      this.#cards.save(card);
    });
  }

  newGeneration(cardId: CardId, fingerprint: CardFingerprint, seenAt: IsoUtc): Promise<StoredCard> {
    return settle(() => this.#cards.newGeneration(cardId, fingerprint, seenAt));
  }

  getDrive(driveId: DriveId): Promise<StoredDrive | null> {
    return settle(() => this.#drives.get(driveId));
  }

  saveDrive(drive: StoredDrive): Promise<void> {
    return settle(() => {
      this.#drives.save(drive);
    });
  }
}

export interface OpenCatalogOptions {
  /** Absolute path of the catalog file (`AppPaths.catalogDb`). */
  path: string;
  /** Defaults to `<dir of path>/registry-backups/catalog`. */
  backupDir?: string;
  guard: WriteGuard;
  clock: Clock;
  platform?: NodeJS.Platform;
  /** Tests only: replaces the built-in migrations. */
  migrations?: readonly Migration[];
}

/** The computer's global catalog: every card, drive, project and session ever seen, plus the hash index. */
export class Catalog {
  readonly database: RegistryDatabase;
  readonly drives: DrivesRepo;
  readonly cards: CardsRepo;
  readonly projects: ProjectsRepo;
  readonly sessions: SessionsRepo;
  readonly locations: LocationsRepo;
  readonly identityStore: IdentityStore;

  private constructor(database: RegistryDatabase) {
    this.database = database;
    this.drives = new DrivesRepo(database);
    this.cards = new CardsRepo(database);
    this.projects = new ProjectsRepo(database);
    this.sessions = new SessionsRepo(database);
    this.locations = new LocationsRepo(database);
    this.identityStore = new CatalogIdentityStore(this.cards, this.drives);
  }

  static open(opts: OpenCatalogOptions): Catalog {
    const database = RegistryDatabase.open({
      path: opts.path,
      backupDir:
        opts.backupDir ?? nodePath.join(nodePath.dirname(opts.path), 'registry-backups', 'catalog'),
      backupPrefix: 'catalog',
      migrations: opts.migrations ?? CATALOG_MIGRATIONS,
      guard: opts.guard,
      clock: opts.clock,
      ...(opts.platform === undefined ? {} : { platform: opts.platform }),
    });
    return new Catalog(database);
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
