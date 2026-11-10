import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type {
  DriveId,
  FileHash,
  HealthCheckProgress,
  IsoUtc,
  VerifyIssue,
  VerifyMode,
  VerifyResult,
  WriteGuard,
} from '@dit/shared';
import { systemClock, type Clock } from '../clock/index.js';
import { DitError, isDitError } from '../errors/index.js';
import {
  readHistory,
  writeGeneration,
  type MhlCreator,
  type MhlEntry,
  type MhlHistory,
} from '../mhl/index.js';
import { foldKey } from '../naming/index.js';
import type { NativeOs } from '../platform/ffi/index.js';
import type { DriveRegistry } from '../registry/index.js';
import { hashFileUncached, VERIFY_BUFFER_BYTES } from './hash-file.js';
import { listVerifiedCopies } from './registry-view.js';
import { walkProjectTree } from './walk.js';

/** Expected hash per project-relative path from an MHL history: last non-failed hash, renames followed. */
export function expectedFromHistory(
  history: MhlHistory,
): Map<string, { relPath: string; hash: FileHash | null }> {
  const map = new Map<string, { relPath: string; hash: FileHash | null }>();
  for (const g of history.generations) {
    for (const e of g.entries) {
      let rec: { relPath: string; hash: FileHash | null } | undefined;
      if (e.previousPath !== undefined) {
        rec = map.get(foldKey(e.previousPath));
        map.delete(foldKey(e.previousPath));
      }
      rec ??= map.get(foldKey(e.path));
      if (e.xxh128 !== undefined && e.action !== 'failed') {
        rec = { relPath: e.path, hash: e.xxh128 as FileHash };
      } else {
        rec = { relPath: e.path, hash: rec?.hash ?? null };
      }
      map.set(foldKey(e.path), rec);
    }
  }
  return map;
}

export interface VerifyAgainstManifestOptions {
  cold: boolean;
  /** Registry of the drive holding the project, with the project folder relative to the drive root. */
  registry?: { registry: DriveRegistry; driveId: DriveId; projectRelPath: string };
  nativeOs?: NativeOs;
  clock?: Clock;
  onProgress?: (p: HealthCheckProgress) => void;
  /** Appends an `in-place` generation recording verified/failed hashes (ASC MHL: verification = new generation). */
  recordGeneration?: { creator: MhlCreator; guard: WriteGuard };
}

/**
 * Re-reads every file of a project without the OS cache and compares it with the registry and the latest
 * MHL hashes. Reports mismatches, missing and extra files. Never modifies media.
 */
export async function verifyAgainstManifest(
  projectRoot: string,
  opts: VerifyAgainstManifestOptions,
): Promise<VerifyResult> {
  const clock = opts.clock ?? systemClock;
  const startedAtUtc = clock.nowUtcIso() as IsoUtc;
  const issues: VerifyIssue[] = [];
  const history = await readHistory(projectRoot);
  for (const p of history.chain.problems) {
    issues.push({
      kind: 'record-conflict',
      relPath: `ascmhl/${p.fileName}`,
      expected: null,
      actual: null,
      detail: `mhl chain: ${p.kind}`,
    });
  }
  const expected = new Map<string, { relPath: string; hash: FileHash | null; other?: FileHash }>();
  for (const [k, v] of expectedFromHistory(history)) expected.set(k, { ...v });
  if (opts.registry) {
    const { registry, driveId, projectRelPath } = opts.registry;
    const prefixLen = projectRelPath.length + 1;
    for (const c of listVerifiedCopies(registry, driveId, projectRelPath)) {
      const rel = c.relPath.slice(prefixLen);
      const cur = expected.get(foldKey(rel));
      if (cur === undefined || cur.hash === null) {
        expected.set(foldKey(rel), { relPath: rel, hash: c.hash });
      } else if (cur.hash !== c.hash) {
        issues.push({
          kind: 'record-conflict',
          relPath: rel,
          expected: c.hash,
          actual: cur.hash,
          detail: 'registry and MHL disagree',
        });
        cur.other = c.hash;
      }
    }
  }

  const walk = await walkProjectTree(projectRoot);
  const onDisk = new Map(walk.files.map((f) => [foldKey(f.relPath), f]));
  const bytesTotal = [...expected.keys()].reduce((s, k) => s + (onDisk.get(k)?.sizeBytes ?? 0), 0);
  const buffer = new Uint8Array(VERIFY_BUFFER_BYTES);
  const cachedReads: string[] = [];
  const mhlEntries: MhlEntry[] = [];
  const mhlKnown = expectedFromHistory(history);
  let filesChecked = 0;
  let filesOk = 0;
  let bytesChecked = 0;
  for (const [key, exp] of expected) {
    const f = onDisk.get(key);
    if (!f) {
      issues.push({
        kind: 'missing',
        relPath: exp.relPath,
        expected: exp.hash,
        actual: null,
        detail: null,
      });
      continue;
    }
    opts.onProgress?.({
      filesDone: filesChecked,
      filesTotal: expected.size,
      bytesDone: bytesChecked,
      bytesTotal,
      currentRelPath: f.relPath,
    });
    try {
      const h = await hashFileUncached(f.absPath, {
        buffer,
        ...(opts.nativeOs ? { nativeOs: opts.nativeOs } : {}),
      });
      filesChecked++;
      bytesChecked += h.sizeBytes;
      if (!h.cacheBypassed) cachedReads.push(f.relPath);
      const ok = h.hash === exp.hash && (exp.other === undefined || exp.other === h.hash);
      if (ok) filesOk++;
      else {
        issues.push({
          kind: 'mismatch',
          relPath: f.relPath,
          expected: exp.hash,
          actual: h.hash,
          detail: null,
        });
      }
      if (mhlKnown.has(key)) {
        mhlEntries.push({
          relPath: f.relPath,
          sizeBytes: h.sizeBytes,
          mtimeUtc: new Date(f.mtimeMs).toISOString(),
          xxh128: h.hash,
          action: h.hash === mhlKnown.get(key)?.hash ? 'verified' : 'failed',
          hashDateUtc: clock.nowUtcIso(),
        });
      }
    } catch (e) {
      if (!isDitError(e)) throw e;
      issues.push({
        kind: e.code === 'NOT_FOUND' ? 'missing' : 'unreadable',
        relPath: f.relPath,
        expected: exp.hash,
        actual: null,
        detail: e.message,
      });
    }
  }
  for (const [key, f] of onDisk) {
    if (!expected.has(key))
      issues.push({
        kind: 'extra',
        relPath: f.relPath,
        expected: null,
        actual: null,
        detail: null,
      });
  }
  if (opts.recordGeneration && mhlEntries.length > 0 && history.chain.ok) {
    await writeGeneration({
      projectRoot,
      entries: mhlEntries,
      creator: opts.recordGeneration.creator,
      process: 'in-place',
      ignore: [],
      nowUtc: clock.nowUtcIso(),
      guard: opts.recordGeneration.guard,
    });
  }
  return finish(
    opts.cold ? 'cold' : 'manifest',
    opts.registry?.driveId ?? null,
    startedAtUtc,
    clock,
    {
      filesExpected: expected.size,
      filesChecked,
      filesOk,
      bytesChecked,
      issues,
      cachedReads,
    },
  );
}

export function finish(
  mode: VerifyMode,
  driveId: DriveId | null,
  startedAtUtc: IsoUtc,
  clock: Clock,
  r: Pick<
    VerifyResult,
    'filesExpected' | 'filesChecked' | 'filesOk' | 'bytesChecked' | 'issues' | 'cachedReads'
  >,
): VerifyResult {
  return {
    mode,
    driveId,
    startedAtUtc,
    finishedAtUtc: clock.nowUtcIso() as IsoUtc,
    ...r,
    passed: r.issues.length === 0,
  };
}

export interface ColdVerifyInput {
  driveId: DriveId;
  projectRelPath: string;
  /** Injected eject + remount (never implemented here); returns the new mount root of the same drive. */
  remount: (driveId: DriveId) => Promise<{ driveRoot: string }>;
  /** Re-opens the drive registry at the new mount (optional). */
  openRegistry?: (driveRoot: string) => DriveRegistry;
  nativeOs?: NativeOs;
  clock?: Clock;
}

/**
 * Level 4 (cold) verification: after the injected eject/remount, confirms the remounted volume is the
 * same drive (by `_DIT/drive.json` id, never by path) and re-reads everything against the manifest.
 */
export async function coldVerify(input: ColdVerifyInput): Promise<VerifyResult> {
  const { driveRoot } = await input.remount(input.driveId);
  let found: unknown = null;
  try {
    const raw = await fs.readFile(nodePath.join(driveRoot, '_DIT', 'drive.json'), 'utf8');
    found = (JSON.parse(raw) as { driveId?: unknown }).driveId ?? null;
  } catch {
    found = null;
  }
  if (found !== input.driveId) {
    throw new DitError('DESTINATION_GONE', 'Remounted volume is not the expected drive', {
      expected: input.driveId,
      found,
    });
  }
  const registry = input.openRegistry?.(driveRoot);
  try {
    return await verifyAgainstManifest(nodePath.join(driveRoot, input.projectRelPath), {
      cold: true,
      ...(registry
        ? { registry: { registry, driveId: input.driveId, projectRelPath: input.projectRelPath } }
        : {}),
      ...(input.nativeOs ? { nativeOs: input.nativeOs } : {}),
      ...(input.clock ? { clock: input.clock } : {}),
    });
  } finally {
    registry?.close();
  }
}
