import fs from 'node:fs';
import nodePath from 'node:path';
import Database from 'better-sqlite3';
import type { WriteGuard } from '@dit/shared';
import type { Clock } from '../clock/index.js';
import { DitError } from '../errors/index.js';
import { KEEP_BACKUPS, createBackup, listBackups, type BackupInfo } from './backups.js';

export interface Migration {
  /** Target `PRAGMA user_version`; versions are consecutive from 1. */
  version: number;
  description: string;
  up: string | ((db: Database.Database) => void);
}

export interface OpenRegistryOptions {
  /** Absolute path of the SQLite file. */
  path: string;
  backupDir: string;
  backupPrefix: string;
  migrations: readonly Migration[];
  guard: WriteGuard;
  clock: Clock;
  platform?: NodeJS.Platform;
  keepBackups?: number;
}

function validateMigrations(migrations: readonly Migration[]): number {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) {
      throw new DitError('INTERNAL', 'Registry migrations must be numbered 1..n', {
        index: i,
        version: m.version,
      });
    }
  });
  return migrations.length;
}

/**
 * One registry SQLite file with the durability settings required on external drives
 * (journal_mode=DELETE, synchronous=FULL, fullfsync=ON on macOS), versioned schema with
 * automatic backup before migrating, rotating backups and batch transactions.
 */
export class RegistryDatabase {
  readonly db: Database.Database;
  readonly path: string;
  readonly #opts: OpenRegistryOptions;

  private constructor(db: Database.Database, opts: OpenRegistryOptions) {
    this.db = db;
    this.path = opts.path;
    this.#opts = opts;
  }

  static open(opts: OpenRegistryOptions): RegistryDatabase {
    const latest = validateMigrations(opts.migrations);
    opts.guard.assertWritable(nodePath.dirname(opts.path));
    opts.guard.assertWritable(opts.path);
    const existed = fs.existsSync(opts.path);
    fs.mkdirSync(nodePath.dirname(opts.path), { recursive: true });

    const db = new Database(opts.path);
    const rdb = new RegistryDatabase(db, opts);
    try {
      rdb.#applyPragmas();
      const current = rdb.schemaVersion;
      if (current > latest) {
        throw new DitError(
          'INVALID_INPUT',
          'Registry was written by a newer version of DIT Ingest',
          {
            reason: 'registry-schema-newer',
            path: opts.path,
            schemaVersion: current,
            supportedVersion: latest,
          },
        );
      }
      if (current < latest) rdb.#migrate(current, existed);
      return rdb;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  #applyPragmas(): void {
    try {
      this.db.pragma('journal_mode = DELETE');
      this.db.pragma('synchronous = FULL');
      if ((this.#opts.platform ?? process.platform) === 'darwin') this.db.pragma('fullfsync = ON');
      this.db.pragma('foreign_keys = ON');
      this.db.pragma('busy_timeout = 5000');
    } catch (err) {
      throw new DitError(
        'READ_ERROR',
        `Registry ${this.path} is unreadable or not a registry`,
        { reason: 'registry-unreadable', path: this.path },
        { cause: err },
      );
    }
  }

  #migrate(from: number, existed: boolean): void {
    let backup: BackupInfo | null = null;
    if (existed && from > 0) backup = this.createBackup(`pre-migrate-v${String(from)}`);
    for (const m of this.#opts.migrations.slice(from)) {
      try {
        this.withBatch(() => {
          if (typeof m.up === 'string') this.db.exec(m.up);
          else m.up(this.db);
          this.db.pragma(`user_version = ${String(m.version)}`);
        });
      } catch (err) {
        throw new DitError(
          'INTERNAL',
          `Registry migration to v${String(m.version)} failed (${m.description})`,
          {
            path: this.path,
            fromVersion: from,
            failedVersion: m.version,
            backupPath: backup?.path ?? null,
          },
          { cause: err },
        );
      }
    }
  }

  get schemaVersion(): number {
    return this.db.pragma('user_version', { simple: true }) as number;
  }

  /** Calls the write guard for this registry file; every write path goes through it. */
  assertWritable(): void {
    this.#opts.guard.assertWritable(this.path);
  }

  /**
   * Runs `fn` as one durable transaction (BEGIN IMMEDIATE … COMMIT). Any throw rolls everything back.
   * Nested calls become savepoints. `fn` must be synchronous.
   */
  withBatch<T>(fn: () => T): T {
    this.assertWritable();
    const run = this.db.transaction(() => {
      const result = fn();
      if (result instanceof Promise) {
        throw new DitError('INTERNAL', 'withBatch callback must be synchronous', {
          path: this.path,
        });
      }
      return result;
    });
    return this.db.inTransaction ? run() : run.immediate();
  }

  /** Writes a durable snapshot to the backup dir and keeps only the newest backups (default 10). */
  createBackup(reason: string): BackupInfo {
    return createBackup({
      db: this.db,
      dir: this.#opts.backupDir,
      prefix: this.#opts.backupPrefix,
      nowUtcIso: this.#opts.clock.nowUtcIso(),
      schemaVersion: this.schemaVersion,
      reason,
      guard: this.#opts.guard,
      keep: this.#opts.keepBackups ?? KEEP_BACKUPS,
    });
  }

  listBackups(): BackupInfo[] {
    return listBackups(this.#opts.backupDir, this.#opts.backupPrefix);
  }

  nowUtcIso(): string {
    return this.#opts.clock.nowUtcIso();
  }

  close(): void {
    if (this.db.open) this.db.close();
  }
}
