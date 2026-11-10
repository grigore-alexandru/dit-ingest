import { promises as fs } from 'node:fs';
import nodePath from 'node:path';

/** Segment patterns never treated as content of a project tree (MHL ignore list + our temp files + OS noise). */
export const PROJECT_TREE_IGNORE = [
  '.DS_Store',
  'ascmhl',
  '_DIT',
  '._*',
  '~dit-*.part',
  '.~dit-*.part',
  'Thumbs.db',
  'desktop.ini',
] as const;

const regexCache = new Map<string, RegExp>();

/** Case-insensitive match of one path segment against a glob with `*` and `?` (no `/`). */
export function segmentMatches(segment: string, pattern: string): boolean {
  let re = regexCache.get(pattern);
  if (!re) {
    const body = Array.from(pattern)
      .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/gu, '\\$&')))
      .join('');
    re = new RegExp(`^${body}$`, 'iu');
    regexCache.set(pattern, re);
  }
  return re.test(segment.normalize('NFC'));
}

/** First pattern matching `segment`, or null. */
export function matchAny(segment: string, patterns: readonly string[]): string | null {
  for (const p of patterns) if (segmentMatches(segment, p)) return p;
  return null;
}

export interface TreeFile {
  /** Relative to the walked root, '/' separators, segments exactly as `readdir` returned them. */
  relPath: string;
  absPath: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface WalkOptions {
  /** Returns the matching pattern to skip an entry (file or directory), or null to keep it. */
  skip?: (name: string, relPath: string, isDir: boolean) => string | null;
}

export interface WalkResult {
  files: TreeFile[];
  skipped: { relPath: string; pattern: string }[];
  /** Symlinks and special files are never followed nor treated as content. */
  special: string[];
}

/** Recursive listing (no symlink following), sorted by relPath for deterministic output. */
export async function walkTree(root: string, opts: WalkOptions = {}): Promise<WalkResult> {
  const out: WalkResult = { files: [], skipped: [], special: [] };
  const visit = async (absDir: string, relDir: string): Promise<void> => {
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    for (const d of entries) {
      const rel = relDir === '' ? d.name : `${relDir}/${d.name}`;
      const abs = nodePath.join(absDir, d.name);
      const isDir = d.isDirectory();
      const hit = opts.skip?.(d.name, rel, isDir) ?? null;
      if (hit !== null) {
        out.skipped.push({ relPath: rel, pattern: hit });
        continue;
      }
      if (isDir) {
        await visit(abs, rel);
      } else if (d.isFile()) {
        const st = await fs.stat(abs);
        out.files.push({ relPath: rel, absPath: abs, sizeBytes: st.size, mtimeMs: st.mtimeMs });
      } else {
        out.special.push(rel);
      }
    }
  };
  await visit(root, '');
  out.files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return out;
}

/** Walk of a project folder with the standard ignore list plus `extra` segment patterns. */
export function walkProjectTree(root: string, extra: readonly string[] = []): Promise<WalkResult> {
  const patterns = [...PROJECT_TREE_IGNORE, ...extra];
  return walkTree(root, { skip: (name) => matchAny(name, patterns) });
}
