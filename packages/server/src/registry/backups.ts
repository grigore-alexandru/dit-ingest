import fs from 'node:fs';
import nodePath from 'node:path';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { WriteGuard } from '@dit/shared';
import { DitError } from '../errors/index.js';

/** Registry backups kept per registry (spec: the last 10 versions). */
export const KEEP_BACKUPS = 10;

export interface BackupInfo {
  path: string;
  name: string;
  /** Compact UTC timestamp from the name, e.g. 20261109T120000000Z. */
  stamp: string;
  schemaVersion: number;
  reason: string;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function backupNameRe(prefix: string): RegExp {
  return new RegExp(
    `^${escapeRe(prefix)}-(\\d{8}T\\d{9}Z(?:_\\d+)?)\\.v(\\d+)\\.([a-z0-9-]+)\\.sqlite$`,
    'u',
  );
}

/** Backups of `prefix` in `dir`, oldest first. Files not matching the exact backup name pattern are ignored. */
export function listBackups(dir: string, prefix: string): BackupInfo[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const re = backupNameRe(prefix);
  const out: BackupInfo[] = [];
  for (const name of names) {
    const m = re.exec(name);
    if (m === null) continue;
    out.push({
      path: nodePath.join(dir, name),
      name,
      stamp: m[1] ?? '',
      schemaVersion: Number(m[2]),
      reason: m[3] ?? '',
    });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function fsyncPath(p: string, flags: string): void {
  const fd = fs.openSync(p, flags);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncDir(dir: string): void {
  if (process.platform === 'win32') return; // directories cannot be opened for flushing on Windows
  fsyncPath(dir, 'r');
}

export interface BackupRequest {
  db: Database.Database;
  dir: string;
  prefix: string;
  /** UTC ISO time of the backup (from the injected clock). */
  nowUtcIso: string;
  schemaVersion: number;
  reason: string;
  guard: WriteGuard;
  keep?: number;
}

/**
 * Writes a consistent, durable snapshot (`VACUUM INTO` a temp name, fsync, rename, directory
 * flush), then rotates: only this registry's own backup files beyond the newest `keep` are removed.
 */
export function createBackup(req: BackupRequest): BackupInfo {
  if (req.db.inTransaction) {
    throw new DitError('INTERNAL', 'Registry backup cannot run inside a batch', { dir: req.dir });
  }
  const reason =
    req.reason
      .toLowerCase()
      .replace(/[^a-z0-9-]+/gu, '-')
      .replace(/^-+|-+$/gu, '') || 'manual';
  const stamp = req.nowUtcIso.replace(/[-:.]/gu, '');
  if (!/^\d{8}T\d{9}Z$/u.test(stamp)) {
    throw new DitError('INVALID_INPUT', `Invalid backup time ${req.nowUtcIso}`, {
      value: req.nowUtcIso,
    });
  }

  req.guard.assertWritable(req.dir);
  fs.mkdirSync(req.dir, { recursive: true });

  let name = '';
  for (let n = 0; ; n++) {
    name = `${req.prefix}-${stamp}${n === 0 ? '' : `_${String(n)}`}.v${String(req.schemaVersion)}.${reason}.sqlite`;
    if (!fs.existsSync(nodePath.join(req.dir, name))) break;
  }
  const finalPath = nodePath.join(req.dir, name);
  const tmpPath = nodePath.join(req.dir, `.${req.prefix}-${randomUUID()}.tmp`);
  req.guard.assertWritable(tmpPath);
  req.guard.assertWritable(finalPath);

  req.db.prepare('VACUUM INTO ?').run(tmpPath);
  fsyncPath(tmpPath, 'r+');
  fs.renameSync(tmpPath, finalPath);
  fsyncDir(req.dir);

  rotateBackups(req.dir, req.prefix, req.keep ?? KEEP_BACKUPS, req.guard);
  return { path: finalPath, name, stamp, schemaVersion: req.schemaVersion, reason };
}

/** Removes the oldest backups of `prefix` so that at most `keep` remain. Returns the removed paths. */
export function rotateBackups(
  dir: string,
  prefix: string,
  keep: number,
  guard: WriteGuard,
): string[] {
  const all = listBackups(dir, prefix);
  const excess = all.slice(0, Math.max(0, all.length - keep));
  for (const b of excess) {
    guard.assertWritable(b.path);
    fs.unlinkSync(b.path);
  }
  return excess.map((b) => b.path);
}
