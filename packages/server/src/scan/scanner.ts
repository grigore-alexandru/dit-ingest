import fs from 'node:fs/promises';
import nodePath from 'node:path';
import type { ScanEntry, ScanIssue, ScanResult } from '@dit/shared';
import { DitError } from '../errors/index.js';

/**
 * Directories written by the OS onto removable media. Never descended into, never copied;
 * their relPaths are reported in `skippedOs`.
 */
export const OS_DIRS: ReadonlySet<string> = new Set(
  [
    '.Spotlight-V100',
    '.fseventsd',
    'System Volume Information',
    '.Trashes',
    '$RECYCLE.BIN',
    '.TemporaryItems',
    '.DocumentRevisions-V100',
  ].map((n) => n.toLowerCase()),
);

export interface ScanOptions {
  signal?: AbortSignal;
}

function errnoOf(e: unknown): string | null {
  if (typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string')
    return e.code;
  return null;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

const byRelPath = (a: { relPath: string }, b: { relPath: string }): number =>
  a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0;

/**
 * Recursively lists the regular files under `root`. Strictly read-only (G1): it only uses
 * `fs.opendir` and `fs.lstat`, never opens a file and never follows symlinks.
 */
export async function scanSource(root: string, opts: ScanOptions = {}): Promise<ScanResult> {
  const rootAbs = nodePath.resolve(root);
  let rootStat;
  try {
    rootStat = await fs.lstat(rootAbs);
  } catch (e) {
    const errno = errnoOf(e);
    throw new DitError(
      errno === 'ENOENT' ? 'NOT_FOUND' : 'READ_ERROR',
      `Cannot access scan root: ${messageOf(e)}`,
      { root: rootAbs, errno },
      { cause: e },
    );
  }
  if (!rootStat.isDirectory()) {
    throw new DitError('INVALID_INPUT', 'Scan root is not a directory', { root: rootAbs });
  }

  const entries: ScanEntry[] = [];
  const skippedOs: string[] = [];
  const errors: ScanIssue[] = [];
  const stack: { abs: string; rel: string }[] = [{ abs: rootAbs, rel: '' }];

  while (stack.length > 0) {
    opts.signal?.throwIfAborted();
    const dir = stack.pop();
    if (dir === undefined) break;
    let handle;
    try {
      handle = await fs.opendir(dir.abs);
    } catch (e) {
      errors.push({
        relPath: dir.rel,
        code: 'dir-unreadable',
        errno: errnoOf(e),
        message: messageOf(e),
      });
      continue;
    }
    try {
      for await (const dirent of handle) {
        const name = dirent.name.normalize('NFC');
        const abs = nodePath.join(dir.abs, dirent.name);
        const rel = dir.rel === '' ? name : `${dir.rel}/${name}`;
        let st;
        try {
          st = await fs.lstat(abs);
        } catch (e) {
          errors.push({
            relPath: rel,
            code: 'stat-failed',
            errno: errnoOf(e),
            message: messageOf(e),
          });
          continue;
        }
        if (st.isSymbolicLink()) {
          errors.push({
            relPath: rel,
            code: 'symlink-skipped',
            errno: null,
            message: 'Symbolic link not followed',
          });
        } else if (st.isDirectory()) {
          if (OS_DIRS.has(name.toLowerCase())) skippedOs.push(rel);
          else stack.push({ abs, rel });
        } else if (st.isFile()) {
          entries.push({
            relPath: rel,
            absPath: abs,
            name,
            ext: extOf(name),
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
            birthtimeMs: st.birthtimeMs,
          });
        } else {
          errors.push({
            relPath: rel,
            code: 'special-file-skipped',
            errno: null,
            message: 'Not a regular file',
          });
        }
      }
    } catch (e) {
      // Reading the directory failed part-way: what was listed so far is kept.
      errors.push({
        relPath: dir.rel,
        code: 'dir-unreadable',
        errno: errnoOf(e),
        message: messageOf(e),
      });
    }
  }

  entries.sort(byRelPath);
  for (let i = 1; i < entries.length; i++) {
    const cur = entries[i];
    if (cur !== undefined && entries[i - 1]?.relPath === cur.relPath) {
      errors.push({
        relPath: cur.relPath,
        code: 'normalization-collision',
        errno: null,
        message: 'Two on-disk names normalize to the same NFC path; both are kept',
      });
    }
  }
  skippedOs.sort();
  errors.sort(byRelPath);
  return { entries, skippedOs, errors };
}
