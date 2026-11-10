import fs from 'node:fs/promises';
import nodePath from 'node:path';
import type { ScanEntry, SourceFacts } from '@dit/shared';
import { createXxh128 } from '../hash/index.js';
import type { MetadataRecord } from '../metadata/index.js';
import { DIT_DIR } from '../registry/index.js';
import { accounting, classify, groupItems, scanSource } from '../scan/index.js';
import { SONY_XML_SIDECAR } from '../scan/classify.js';
import type { CaptureMeta } from '../time/index.js';
import type { BasisSource, PlannerDeps, PlanSourceInput } from './types.js';

export const itemIdOf = (sourceId: string, relPath: string): string => `${sourceId}:${relPath}`;

/** xxh128 over sorted `relPath\tsize\tmtimeMs\n` lines (card.ts listingHash definition). */
export function listingHashOf(entries: readonly ScanEntry[]): string {
  const h = createXxh128();
  const lines = entries
    .map((e) => `${e.relPath}\t${String(e.sizeBytes)}\t${String(e.mtimeMs)}\n`)
    .sort();
  h.update(Buffer.from(lines.join(''), 'utf8'));
  return h.digestHex();
}

/** Current listing facts of a source, compared by `revalidate` with the frozen plan. */
export async function collectSourceFacts(sourceId: string, root: string): Promise<SourceFacts> {
  const { entries } = await scanSource(root);
  return {
    sourceId,
    listingHash: listingHashOf(entries),
    fileCount: entries.length,
    totalBytes: entries.reduce((a, e) => a + e.sizeBytes, 0),
  };
}

/** Read-only scan, classification, grouping and listing hash of one source. */
export async function analyzeSource(input: PlanSourceInput): Promise<BasisSource> {
  const scan = await scanSource(input.root);
  const classifications = scan.entries.map(classify);
  accounting(scan.entries, classifications); // throws when the books do not balance (G6)
  const groups = groupItems(scan.entries, classifications);
  let hasDriveJson = false;
  try {
    hasDriveJson = (await fs.lstat(nodePath.join(input.root, DIT_DIR, 'drive.json'))).isFile();
  } catch {
    hasDriveJson = false;
  }
  return {
    input,
    entries: scan.entries,
    classifications,
    groups,
    scanIssues: scan.errors,
    skippedOs: scan.skippedOs,
    listingHash: listingHashOf(scan.entries),
    hasDriveJson,
  };
}

function captureOf(r: MetadataRecord, entry: ScanEntry): CaptureMeta {
  return {
    make: r.make,
    model: r.model,
    bodySerial: r.bodySerial,
    isVideo: r.isVideo,
    dateTimeOriginal: r.dateTimeOriginal,
    offsetTimeOriginal: r.offsetTimeOriginal,
    subSecTimeOriginal: r.subSecTimeOriginal,
    gpsDateTime: r.gpsDateTime,
    quickTimeCreateDate: r.quickTimeCreateDate,
    quickTimeMediaCreateDate: r.quickTimeMediaCreateDate,
    keysCreationDate: r.keysCreationDate,
    xmlCreationDate: r.xmlCreationDate,
    sidecarCreationDate: r.sidecarCreationDate,
    durationSec: r.durationSec,
    fileMtimeMs: r.fileMtimeMs ?? Math.trunc(entry.mtimeMs),
  };
}

/** Capture metadata for a file that was not (or could not be) read: only the scanner's mtime. */
export function minimalCapture(entry: ScanEntry, isVideo: boolean): CaptureMeta {
  return {
    make: null,
    model: null,
    bodySerial: null,
    isVideo,
    dateTimeOriginal: null,
    offsetTimeOriginal: null,
    subSecTimeOriginal: null,
    gpsDateTime: null,
    quickTimeCreateDate: null,
    quickTimeMediaCreateDate: null,
    keysCreationDate: null,
    xmlCreationDate: null,
    sidecarCreationDate: null,
    durationSec: null,
    fileMtimeMs: Math.trunc(entry.mtimeMs),
  };
}

const BATCH = 256;

/** Reads metadata of every group primary (photo/video/audio) and Sony XML sidecars; read-only (G1). */
export async function readCaptures(
  sources: readonly BasisSource[],
  metadata: PlannerDeps['metadata'],
): Promise<Map<string, { capture: CaptureMeta; error: string | null }>> {
  const jobs: { itemId: string; entry: ScanEntry; sidecarOf: string | null }[] = [];
  for (const s of sources) {
    const byRel = new Map(s.entries.map((e, i) => [e.relPath, i]));
    for (const g of s.groups) {
      const pi = byRel.get(g.primary);
      const pc = pi === undefined ? undefined : s.classifications[pi];
      const pe = pi === undefined ? undefined : s.entries[pi];
      if (pe === undefined || pc === undefined || pc.category === 'other') continue;
      const primaryId = itemIdOf(s.input.sourceId, g.primary);
      jobs.push({ itemId: primaryId, entry: pe, sidecarOf: null });
      for (const m of g.members.slice(1)) {
        const e = s.entries[byRel.get(m) ?? -1];
        if (e !== undefined && SONY_XML_SIDECAR.test(e.name)) {
          jobs.push({ itemId: itemIdOf(s.input.sourceId, m), entry: e, sidecarOf: primaryId });
        }
      }
    }
  }
  const out = new Map<string, { capture: CaptureMeta; error: string | null }>();
  const sidecarDates = new Map<string, string>();
  for (let i = 0; i < jobs.length; i += BATCH) {
    const batch = jobs.slice(i, i + BATCH);
    const records = await metadata.readMetadata(batch.map((j) => j.entry.absPath));
    batch.forEach((j, k) => {
      const r = records[k];
      if (j.sidecarOf !== null) {
        const d = r?.xmlCreationDate ?? null;
        if (d !== null) sidecarDates.set(j.sidecarOf, d);
        return;
      }
      if (r?.error !== null) {
        out.set(j.itemId, {
          capture: minimalCapture(j.entry, false),
          error: r?.error ?? 'no metadata record',
        });
      } else {
        out.set(j.itemId, { capture: captureOf(r, j.entry), error: null });
      }
    });
  }
  for (const [primaryId, date] of sidecarDates) {
    const c = out.get(primaryId);
    if (c !== undefined) c.capture = { ...c.capture, sidecarCreationDate: date };
  }
  return out;
}
