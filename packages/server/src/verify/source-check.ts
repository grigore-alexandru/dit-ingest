import nodePath from 'node:path';
import type { FileHash, IsoUtc, VerifyIssue, VerifyResult } from '@dit/shared';
import { systemClock, type Clock } from '../clock/index.js';
import { isDitError } from '../errors/index.js';
import { foldKey } from '../naming/index.js';
import type { NativeOs } from '../platform/ffi/index.js';
import { hashFileUncached, VERIFY_BUFFER_BYTES } from './hash-file.js';
import { finish } from './manifest.js';
import { walkTree } from './walk.js';

export interface SourceExpectation {
  /** Relative to the source (card) root. */
  relPath: string;
  /** Hash recorded for the copies (null = unknown, the file is only hashed). */
  xxh128: FileHash | null;
}

interface CheckOpts {
  nativeOs?: NativeOs;
  clock?: Clock;
}

async function check(
  root: string,
  items: SourceExpectation[],
  opts: CheckOpts,
  issues: VerifyIssue[],
): Promise<{
  checked: number;
  ok: number;
  bytes: number;
  cached: string[];
  hashes: Map<string, FileHash>;
}> {
  const buffer = new Uint8Array(VERIFY_BUFFER_BYTES);
  const out = {
    checked: 0,
    ok: 0,
    bytes: 0,
    cached: [] as string[],
    hashes: new Map<string, FileHash>(),
  };
  for (const it of items) {
    try {
      const h = await hashFileUncached(nodePath.join(root, it.relPath), {
        buffer,
        ...(opts.nativeOs ? { nativeOs: opts.nativeOs } : {}),
      });
      out.checked++;
      out.bytes += h.sizeBytes;
      out.hashes.set(it.relPath, h.hash);
      if (!h.cacheBypassed) out.cached.push(it.relPath);
      if (it.xxh128 === null) continue;
      if (h.hash === it.xxh128) out.ok++;
      else
        issues.push({
          kind: 'mismatch',
          relPath: it.relPath,
          expected: it.xxh128,
          actual: h.hash,
          detail: null,
        });
    } catch (e) {
      if (!isDitError(e)) throw e;
      issues.push({
        kind: e.code === 'NOT_FOUND' ? 'missing' : 'unreadable',
        relPath: it.relPath,
        expected: it.xxh128,
        actual: null,
        detail: e.message,
      });
    }
  }
  return out;
}

/**
 * Paranoid mode (level 5): re-reads the source after copying (read-only) and compares with the hash the
 * copies were verified against. Catches a block corrupted in RAM before both hashes were computed.
 */
export async function paranoidSourceCheck(
  sourceRoot: string,
  items: SourceExpectation[],
  opts: CheckOpts = {},
): Promise<VerifyResult> {
  const clock = opts.clock ?? systemClock;
  const started = clock.nowUtcIso() as IsoUtc;
  const issues: VerifyIssue[] = [];
  const r = await check(sourceRoot, items, opts, issues);
  return finish('paranoid', null, started, clock, {
    filesExpected: items.length,
    filesChecked: r.checked,
    filesOk: r.ok,
    bytesChecked: r.bytes,
    issues,
    cachedReads: r.cached,
  });
}

/**
 * Strict mode: rehashes every file on the card (full listing, read-only) and compares with the expected
 * hashes. Files on the card that were never expected are reported as `extra` (with their hash).
 */
export async function strictCardRehash(
  cardRoot: string,
  expected: SourceExpectation[],
  opts: CheckOpts = {},
): Promise<VerifyResult & { listing: { relPath: string; xxh128: FileHash }[] }> {
  const clock = opts.clock ?? systemClock;
  const started = clock.nowUtcIso() as IsoUtc;
  const issues: VerifyIssue[] = [];
  const walk = await walkTree(cardRoot);
  const exp = new Map(expected.map((e) => [foldKey(e.relPath), e]));
  const seen = new Set<string>();
  const items = walk.files.map((f) => {
    seen.add(foldKey(f.relPath));
    return { relPath: f.relPath, xxh128: exp.get(foldKey(f.relPath))?.xxh128 ?? null };
  });
  const r = await check(cardRoot, items, opts, issues);
  for (const it of items) {
    if (!exp.has(foldKey(it.relPath)))
      issues.push({
        kind: 'extra',
        relPath: it.relPath,
        expected: null,
        actual: r.hashes.get(it.relPath) ?? null,
        detail: null,
      });
  }
  for (const e of expected) {
    if (!seen.has(foldKey(e.relPath)))
      issues.push({
        kind: 'missing',
        relPath: e.relPath,
        expected: e.xxh128,
        actual: null,
        detail: null,
      });
  }
  return {
    ...finish('strict', null, started, clock, {
      filesExpected: expected.length,
      filesChecked: r.checked,
      filesOk: r.ok,
      bytesChecked: r.bytes,
      issues,
      cachedReads: r.cached,
    }),
    listing: [...r.hashes].map(([relPath, xxh128]) => ({ relPath, xxh128 })),
  };
}
