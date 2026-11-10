import { randomUUID } from 'node:crypto';
import nodePath from 'node:path';
import { DitError } from '../errors/index.js';
import type { IoProvider } from './io.js';

/** Our temp files, exactly: `~dit-<uuid v4>.part`, dot-prefixed on macOS. Nothing else is ever auto-deleted (G3). */
export const PART_NAME =
  /^\.?~dit-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.part$/;

export function isPartName(name: string): boolean {
  return PART_NAME.test(name);
}

export function newPartName(style: IoProvider['partStyle']): string {
  return `${style === 'dot' ? '.' : ''}~dit-${randomUUID()}.part`;
}

/** Absolute path of `relPath` ('/'-separated) under `root`; rejects anything that would escape `root`. */
export function resolveUnder(root: string, relPath: string): string {
  const segs = relPath.split('/');
  if (
    relPath === '' ||
    relPath.startsWith('/') ||
    segs.some((s) => s === '' || s === '.' || s === '..' || s.includes('\\'))
  ) {
    throw new DitError('INVALID_INPUT', 'not a clean relative path', { relPath });
  }
  return nodePath.join(root, ...segs);
}

/** `dir/name.ext` → `dir/name_<n>.ext` (n ≥ 1); the extension is the part after the last dot of the name. */
export function suffixedRelPath(relPath: string, n: number): string {
  const slash = relPath.lastIndexOf('/');
  const dir = relPath.slice(0, slash + 1);
  const name = relPath.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  return `${dir}${stem}_${String(n)}${ext}`;
}

/** Posix dirname of a relative path ('' for top level). */
export function relDir(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  return slash < 0 ? '' : relPath.slice(0, slash);
}
