import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type {
  DriveId,
  FileHash,
  IsoUtc,
  ProjectId,
  ReplicaRole,
  SyncDeferred,
  SyncExcluded,
} from '@dit/shared';
import { isDitError } from '../errors/index.js';
import { foldKey } from '../naming/index.js';
import type { NativeOs } from '../platform/ffi/index.js';
import type { DriveRegistry } from '../registry/index.js';
import { hashFileUncached, VERIFY_BUFFER_BYTES } from '../verify/hash-file.js';
import { readMeta, writeMeta } from '../verify/registry-view.js';
import { matchAny, PROJECT_TREE_IGNORE, walkTree } from '../verify/walk.js';

/** Resolve-generated content excluded from sync by default (configurable). */
export const RESOLVE_GENERATED = ['CacheClip', '.gallery', 'ProxyMedia'] as const;

export interface SyncExclusions {
  patterns: string[];
  /** `.drp` project files (default: included). */
  includeResolveProjects: boolean;
  /** Export/render folders (default: included). */
  includeExports: boolean;
  exportFolders: string[];
}

export const DEFAULT_EXCLUSIONS: SyncExclusions = {
  patterns: [...RESOLVE_GENERATED],
  includeResolveProjects: true,
  includeExports: true,
  exportFolders: ['Exports', 'Renders'],
};

export function exclusionPatterns(x: Partial<SyncExclusions> = {}): string[] {
  const c = { ...DEFAULT_EXCLUSIONS, ...x };
  return [
    ...c.patterns,
    ...(c.includeResolveProjects ? [] : ['*.drp']),
    ...(c.includeExports ? [] : c.exportFolders),
  ];
}

export interface SyncSideInput {
  driveId: DriveId;
  role: ReplicaRole;
  /** null = drive not connected. */
  driveRoot: string | null;
  /** Expected project folder relative to the drive root. */
  projectRelPath: string;
  registry: DriveRegistry | null;
  physicalDiskKey: string | null;
  deviceKind: string;
}

export const PROJECT_JSON = '_DIT/project.json';

export async function readProjectId(projectRoot: string): Promise<ProjectId | null> {
  try {
    const raw = JSON.parse(await fs.readFile(nodePath.join(projectRoot, PROJECT_JSON), 'utf8')) as {
      projectId?: unknown;
    };
    return typeof raw.projectId === 'string' ? (raw.projectId as ProjectId) : null;
  } catch {
    return null;
  }
}

/** Finds the project folder on a drive by its UUID (survives folder renames). Drive-relative or null. */
export async function locateProject(
  driveRoot: string,
  projectId: ProjectId,
  expectedRelPath: string,
  maxDepth = 3,
): Promise<string | null> {
  if ((await readProjectId(nodePath.join(driveRoot, expectedRelPath))) === projectId)
    return expectedRelPath;
  let level = [''];
  for (let depth = 0; depth < maxDepth; depth++) {
    const next: string[] = [];
    for (const rel of level) {
      let entries;
      try {
        entries = await fs.readdir(nodePath.join(driveRoot, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of entries) {
        if (!d.isDirectory() || d.name.startsWith('.') || d.name === '_DIT') continue;
        const child = rel === '' ? d.name : `${rel}/${d.name}`;
        if ((await readProjectId(nodePath.join(driveRoot, child))) === projectId) return child;
        next.push(child);
      }
    }
    level = next;
  }
  return null;
}

export interface ScannedFile {
  relPath: string;
  absPath: string;
  sizeBytes: number;
  mtimeMs: number;
  hash: FileHash;
}

export interface KnownFile {
  sizeBytes: number;
  mtimeMs: number;
  hash: FileHash;
}

export interface SideScan {
  files: Map<string, ScannedFile>;
  excluded: SyncExcluded[];
  deferred: SyncDeferred[];
}

/**
 * Lists a project folder for sync: size+mtime unchanged vs `known` reuses the hash, otherwise the file is
 * hashed (uncached). A file whose size/mtime changes while being read is deferred (growing).
 * `_DIT/project.json` is included (project identity travels); the rest of `_DIT` is not.
 */
export async function scanSide(input: {
  projectRoot: string;
  driveId: DriveId;
  known: Map<string, KnownFile>;
  exclusions: string[];
  deep: boolean;
  nativeOs?: NativeOs;
}): Promise<SideScan> {
  const out: SideScan = { files: new Map(), excluded: [], deferred: [] };
  const ignore = [...PROJECT_TREE_IGNORE];
  const walk = await walkTree(input.projectRoot, {
    skip: (name, rel) => {
      const ig = matchAny(name, ignore);
      if (ig !== null) return ig;
      const ex = matchAny(name, input.exclusions);
      if (ex !== null) out.excluded.push({ driveId: input.driveId, relPath: rel, pattern: ex });
      return ex;
    },
  });
  const pj = nodePath.join(input.projectRoot, PROJECT_JSON);
  const pst = await fs.stat(pj).catch(() => null);
  if (pst?.isFile() === true) {
    walk.files.push({
      relPath: PROJECT_JSON,
      absPath: pj,
      sizeBytes: pst.size,
      mtimeMs: pst.mtimeMs,
    });
  }
  const buffer = new Uint8Array(VERIFY_BUFFER_BYTES);
  for (const f of walk.files) {
    const key = foldKey(f.relPath);
    const k = input.known.get(key);
    if (!input.deep && k?.sizeBytes === f.sizeBytes && k.mtimeMs === f.mtimeMs) {
      out.files.set(key, { ...f, hash: k.hash });
      continue;
    }
    try {
      const h = await hashFileUncached(f.absPath, {
        buffer,
        ...(input.nativeOs ? { nativeOs: input.nativeOs } : {}),
      });
      const after = await fs.stat(f.absPath);
      if (
        after.size !== f.sizeBytes ||
        after.mtimeMs !== f.mtimeMs ||
        h.sizeBytes !== f.sizeBytes
      ) {
        out.deferred.push({
          driveId: input.driveId,
          relPath: f.relPath,
          reason: 'growing',
          detail: 'size or mtime changed while reading',
        });
        continue;
      }
      out.files.set(key, { ...f, hash: h.hash });
    } catch (e) {
      if (!isDitError(e)) throw e;
      out.deferred.push({
        driveId: input.driveId,
        relPath: f.relPath,
        reason: 'unreadable',
        detail: e.message,
      });
    }
  }
  return out;
}

// ---- base snapshot: last common synced state, stored in each drive's registry ----

export interface BaseSnapshot {
  v: 1;
  projectId: ProjectId;
  peerDriveId: DriveId;
  syncedAtUtc: IsoUtc;
  projectDirName: string;
  /** relPath → [hash, size, mtimeMs of THIS drive's copy] */
  files: Record<string, [FileHash, number, number]>;
}

const baseKey = (projectId: ProjectId, peer: DriveId): string => `sync-base:${projectId}:${peer}`;

export function readBase(
  reg: DriveRegistry | null,
  projectId: ProjectId,
  peer: DriveId,
): BaseSnapshot | null {
  if (reg === null) return null;
  const v = readMeta(reg, baseKey(projectId, peer));
  return v === null ? null : (JSON.parse(v) as BaseSnapshot);
}

export function writeBase(reg: DriveRegistry | null, snap: BaseSnapshot): void {
  if (reg !== null) writeMeta(reg, baseKey(snap.projectId, snap.peerDriveId), JSON.stringify(snap));
}

export interface CommonBase {
  syncedAtUtc: IsoUtc | null;
  projectDirName: string | null;
  files: Map<string, { relPath: string; hash: FileHash }>;
}

/**
 * Common base of two snapshots. Entries the two disagree on are dropped (safer: they become
 * conflicts or copies, never deletions).
 */
export function commonBase(a: BaseSnapshot | null, b: BaseSnapshot | null): CommonBase {
  const files = new Map<string, { relPath: string; hash: FileHash }>();
  const src = a ?? b;
  if (!src) return { syncedAtUtc: null, projectDirName: null, files };
  const other = a && b ? b : null;
  const otherMap = other
    ? new Map(Object.entries(other.files).map(([p, v]) => [foldKey(p), v[0]]))
    : null;
  for (const [p, v] of Object.entries(src.files)) {
    const k = foldKey(p);
    if (otherMap && otherMap.get(k) !== v[0]) continue;
    files.set(k, { relPath: p, hash: v[0] });
  }
  return {
    syncedAtUtc: src.syncedAtUtc,
    projectDirName:
      other && other.projectDirName !== src.projectDirName ? null : src.projectDirName,
    files,
  };
}

/** Known size+mtime+hash of a side from its own snapshot (for hash reuse and corruption detection). */
export function knownFromSnapshot(s: BaseSnapshot | null): Map<string, KnownFile> {
  const m = new Map<string, KnownFile>();
  if (s)
    for (const [p, v] of Object.entries(s.files))
      m.set(foldKey(p), { hash: v[0], sizeBytes: v[1], mtimeMs: v[2] });
  return m;
}
