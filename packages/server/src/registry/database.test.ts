import fs from 'node:fs';
import nodePath from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isDitError } from '../errors/index.js';
import {
  KEEP_BACKUPS,
  RegistryDatabase,
  listBackups,
  type Migration,
  type OpenRegistryOptions,
} from './index.js';
import { fakeClock, makeTempDir, recordingGuard, type RecordingGuard } from './test-helpers.js';

const M1: Migration = {
  version: 1,
  description: 'items',
  up: 'CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT NOT NULL) STRICT;',
};
const M2: Migration = {
  version: 2,
  description: 'add column',
  up: "ALTER TABLE items ADD COLUMN extra TEXT NOT NULL DEFAULT 'x';",
};
const BAD: Migration = {
  version: 2,
  description: 'broken',
  up: (db) => {
    db.exec('CREATE TABLE half_done (id INTEGER)');
    throw new Error('boom');
  },
};

function catchDit(fn: () => unknown): { code: string; details: Record<string, unknown> } {
  try {
    fn();
  } catch (e) {
    if (isDitError(e)) return { code: e.code, details: e.details };
    throw e;
  }
  throw new Error('expected a DitError');
}

describe('RegistryDatabase', () => {
  let tmp: ReturnType<typeof makeTempDir>;
  let guard: RecordingGuard;
  let clock: ReturnType<typeof fakeClock>;
  let opts: OpenRegistryOptions;

  beforeEach(() => {
    tmp = makeTempDir();
    guard = recordingGuard();
    clock = fakeClock();
    opts = {
      path: nodePath.join(tmp.dir, 'drive', '_DIT', 'registry.sqlite'),
      backupDir: nodePath.join(tmp.dir, 'drive', '_DIT', 'registry-backups'),
      backupPrefix: 'registry',
      migrations: [M1],
      guard,
      clock,
      platform: 'darwin',
    };
  });
  afterEach(() => {
    tmp.cleanup();
  });

  it('applies the durability pragmas (fullfsync on macOS)', () => {
    const rdb = RegistryDatabase.open(opts);
    expect(rdb.db.pragma('journal_mode', { simple: true })).toBe('delete');
    expect(rdb.db.pragma('synchronous', { simple: true })).toBe(2);
    expect(rdb.db.pragma('fullfsync', { simple: true })).toBe(1);
    expect(rdb.db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(rdb.db.pragma('busy_timeout', { simple: true })).toBe(5000);
    rdb.close();
    const win = RegistryDatabase.open({ ...opts, platform: 'win32' });
    expect(win.db.pragma('fullfsync', { simple: true })).toBe(0);
    win.close();
  });

  it('creates a fresh registry at the latest version without a backup', () => {
    const rdb = RegistryDatabase.open({ ...opts, migrations: [M1, M2] });
    expect(rdb.schemaVersion).toBe(2);
    expect(rdb.listBackups()).toEqual([]);
    rdb.close();
  });

  it('backs up before migrating and keeps the data', () => {
    const v1 = RegistryDatabase.open(opts);
    v1.withBatch(() => v1.db.prepare('INSERT INTO items (v) VALUES (?)').run('kept'));
    v1.close();

    clock.advance(1000);
    const v2 = RegistryDatabase.open({ ...opts, migrations: [M1, M2] });
    expect(v2.schemaVersion).toBe(2);
    expect(v2.db.prepare('SELECT v, extra FROM items').all()).toEqual([{ v: 'kept', extra: 'x' }]);
    const backups = v2.listBackups();
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatchObject({
      schemaVersion: 1,
      reason: 'pre-migrate-v1',
      stamp: '20261109T120001000Z',
    });
    v2.close();

    const snap = new Database(backups[0]?.path ?? '', { readonly: true });
    expect(snap.pragma('user_version', { simple: true })).toBe(1);
    expect(snap.prepare('SELECT v FROM items').all()).toEqual([{ v: 'kept' }]);
    snap.close();
  });

  it('a failing migration rolls back, leaves the previous version intact and names the backup', () => {
    const v1 = RegistryDatabase.open(opts);
    v1.withBatch(() => v1.db.prepare('INSERT INTO items (v) VALUES (?)').run('safe'));
    v1.close();

    const err = catchDit(() => RegistryDatabase.open({ ...opts, migrations: [M1, BAD] }));
    expect(err.code).toBe('INTERNAL');
    expect(err.details).toMatchObject({ fromVersion: 1, failedVersion: 2 });
    expect(typeof err.details.backupPath).toBe('string');
    expect(fs.existsSync(err.details.backupPath as string)).toBe(true);

    const again = RegistryDatabase.open(opts);
    expect(again.schemaVersion).toBe(1);
    expect(
      again.db.prepare("SELECT name FROM sqlite_master WHERE name = 'half_done'").all(),
    ).toEqual([]);
    expect(again.db.prepare('SELECT v FROM items').all()).toEqual([{ v: 'safe' }]);
    again.close();
  });

  it('refuses a registry written by a newer version', () => {
    RegistryDatabase.open({ ...opts, migrations: [M1, M2] }).close();
    const err = catchDit(() => RegistryDatabase.open(opts));
    expect(err.code).toBe('INVALID_INPUT');
    expect(err.details.reason).toBe('registry-schema-newer');
  });

  it('reports a file that is not a database as unreadable without touching it', () => {
    fs.mkdirSync(nodePath.dirname(opts.path), { recursive: true });
    fs.writeFileSync(opts.path, 'not a database at all, just text '.repeat(200));
    const before = fs.readFileSync(opts.path);
    const err = catchDit(() => RegistryDatabase.open(opts));
    expect(err.code).toBe('READ_ERROR');
    expect(fs.readFileSync(opts.path).equals(before)).toBe(true);
  });

  it('rejects migrations that are not numbered 1..n', () => {
    expect(catchDit(() => RegistryDatabase.open({ ...opts, migrations: [M2] })).code).toBe(
      'INTERNAL',
    );
  });

  describe('withBatch', () => {
    it('commits all writes of a batch durably', () => {
      const rdb = RegistryDatabase.open(opts);
      rdb.withBatch(() => {
        for (let i = 0; i < 50; i++)
          rdb.db.prepare('INSERT INTO items (v) VALUES (?)').run(`f${String(i)}`);
      });
      rdb.close();
      const reopened = RegistryDatabase.open(opts);
      expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 50 });
      reopened.close();
    });

    it('rolls back everything when the batch throws', () => {
      const rdb = RegistryDatabase.open(opts);
      expect(() =>
        rdb.withBatch(() => {
          rdb.db.prepare('INSERT INTO items (v) VALUES (?)').run('a');
          rdb.db.prepare('INSERT INTO items (v) VALUES (?)').run('b');
          throw new Error('crash mid-batch');
        }),
      ).toThrow('crash mid-batch');
      expect(rdb.db.inTransaction).toBe(false);
      expect(rdb.db.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 0 });
      rdb.close();
    });

    it('nested batches are savepoints: an inner failure caught by the outer keeps the rest', () => {
      const rdb = RegistryDatabase.open(opts);
      rdb.withBatch(() => {
        rdb.db.prepare('INSERT INTO items (v) VALUES (?)').run('outer');
        try {
          rdb.withBatch(() => {
            rdb.db.prepare('INSERT INTO items (v) VALUES (?)').run('inner');
            throw new Error('inner fails');
          });
        } catch {
          // handled
        }
      });
      expect(rdb.db.prepare('SELECT v FROM items').all()).toEqual([{ v: 'outer' }]);
      rdb.close();
    });

    it('rejects an async callback and rolls back', () => {
      const rdb = RegistryDatabase.open(opts);
      const err = catchDit(() =>
        rdb.withBatch(() => {
          rdb.db.prepare('INSERT INTO items (v) VALUES (?)').run('a');
          return Promise.resolve();
        }),
      );
      expect(err.code).toBe('INTERNAL');
      expect(rdb.db.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 0 });
      rdb.close();
    });
  });

  describe('write guard', () => {
    it('is consulted before creating the registry; a refusal creates nothing', () => {
      guard.forbidden.push(nodePath.join(tmp.dir, 'drive'));
      expect(catchDit(() => RegistryDatabase.open(opts)).code).toBe('SOURCE_WRITE_FORBIDDEN');
      expect(fs.existsSync(nodePath.join(tmp.dir, 'drive'))).toBe(false);
    });

    it('is consulted on every batch; a refusal writes nothing', () => {
      const rdb = RegistryDatabase.open(opts);
      guard.calls.length = 0;
      rdb.withBatch(() => rdb.db.prepare('INSERT INTO items (v) VALUES (?)').run('ok'));
      expect(guard.calls).toEqual([opts.path]);
      guard.forbidden.push(opts.path);
      expect(
        catchDit(() =>
          rdb.withBatch(() => rdb.db.prepare('INSERT INTO items (v) VALUES (?)').run('no')),
        ).code,
      ).toBe('SOURCE_WRITE_FORBIDDEN');
      expect(rdb.db.prepare('SELECT v FROM items').all()).toEqual([{ v: 'ok' }]);
      rdb.close();
    });

    it('guards backup files', () => {
      const rdb = RegistryDatabase.open(opts);
      guard.forbidden.push(opts.backupDir);
      expect(catchDit(() => rdb.createBackup('manual')).code).toBe('SOURCE_WRITE_FORBIDDEN');
      expect(fs.existsSync(opts.backupDir)).toBe(false);
      rdb.close();
    });
  });

  describe('backups', () => {
    it(`rotates to the last ${String(KEEP_BACKUPS)} and leaves foreign files alone`, () => {
      const rdb = RegistryDatabase.open(opts);
      fs.mkdirSync(opts.backupDir, { recursive: true });
      const foreign = [
        'notes.txt',
        'registry-old.sqlite',
        'catalog-20261109T120000000Z.v1.manual.sqlite',
      ];
      for (const f of foreign) fs.writeFileSync(nodePath.join(opts.backupDir, f), 'x');

      const made: string[] = [];
      for (let i = 0; i < 12; i++) {
        rdb.withBatch(() =>
          rdb.db.prepare('INSERT INTO items (v) VALUES (?)').run(`r${String(i)}`),
        );
        made.push(rdb.createBackup('session-end').name);
        clock.advance(60_000);
      }
      const kept = rdb.listBackups().map((b) => b.name);
      expect(kept).toEqual(made.slice(2));
      for (const f of foreign) expect(fs.existsSync(nodePath.join(opts.backupDir, f))).toBe(true);
      expect(fs.readdirSync(opts.backupDir).filter((n) => n.endsWith('.tmp'))).toEqual([]);

      const newest = new Database(rdb.listBackups().at(-1)?.path ?? '', { readonly: true });
      expect(newest.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 12 });
      newest.close();
      rdb.close();
    });

    it('never overwrites a backup taken in the same millisecond', () => {
      const rdb = RegistryDatabase.open(opts);
      const a = rdb.createBackup('manual');
      const b = rdb.createBackup('manual');
      expect(a.name).toBe('registry-20261109T120000000Z.v1.manual.sqlite');
      expect(b.name).toBe('registry-20261109T120000000Z_1.v1.manual.sqlite');
      expect(listBackups(opts.backupDir, 'registry').map((x) => x.name)).toEqual([a.name, b.name]);
      rdb.close();
    });

    it('normalizes the reason and refuses to run inside a batch', () => {
      const rdb = RegistryDatabase.open(opts);
      expect(rdb.createBackup('Before Sync!').reason).toBe('before-sync');
      expect(catchDit(() => rdb.withBatch(() => rdb.createBackup('x'))).code).toBe('INTERNAL');
      rdb.close();
    });
  });
});
