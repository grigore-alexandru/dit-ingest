import type { Category, Classification, MediaGroup, MediaGroupKind, ScanEntry } from '@dit/shared';
import { DitError } from '../errors/index.js';
import {
  classify,
  dirOf,
  HEIF_EXTS,
  JPEG_EXTS,
  RAW_EXTS,
  SONY_XML_SIDECAR,
  stemOf,
  structuredUnitOf,
} from './classify.js';

/** A FAT32 split chunk sits just under the 4 GiB file-size limit. */
export const SPLIT_MIN_BYTES = 3.5 * 1024 ** 3;
export const SPLIT_MAX_BYTES = 4 * 1024 ** 3;
/** Live Photo movies are ~3 s clips; a larger MOV with the same name is treated as a real video. */
export const LIVE_PHOTO_MAX_MOV_BYTES = 50 * 1024 ** 2;
/** Burst/timelapse: at least this many JPEGs with consecutive numbers… */
export const BURST_MIN_COUNT = 50;
/** …each taken at most this long after the previous one (mtime; FAT has 2 s resolution). */
export const BURST_MAX_GAP_MS = 5000;

interface Item {
  e: ScanEntry;
  c: Classification;
  dirStem: string; // `${dir}|${stem lowercase}`
}

interface Draft {
  kind: MediaGroupKind;
  members: Item[]; // primary first
  unitRoot: string | null;
  sequenceId: string | null;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byRel = (a: Item, b: Item): number => cmp(a.e.relPath, b.e.relPath);

function primaryOf(d: Draft): Item {
  const p = d.members[0];
  if (p === undefined) throw new DitError('INTERNAL', 'Empty media group');
  return p;
}

/** Splits a stem into a text prefix and its trailing number, e.g. `DJI_0012` → `DJI_`, 12. */
function numbered(stem: string): { prefix: string; num: number; width: number } | null {
  const m = /^(.*?)(\d+)$/.exec(stem);
  if (m?.[2] === undefined) return null;
  return { prefix: (m[1] ?? '').toLowerCase(), num: Number(m[2]), width: m[2].length };
}

/** GoPro chapter naming: GOPRnnnn + GPccnnnn (HERO ≤ 5), Gxccnnnn (HERO6+, x = H/X/…). */
function goproChapter(stem: string): { series: string; chapter: number } | null {
  const up = stem.toUpperCase();
  let m = /^GOPR(\d{4})$/.exec(up);
  if (m) return { series: `old:${m[1] ?? ''}`, chapter: 0 };
  m = /^GP(\d{2})(\d{4})$/.exec(up);
  if (m) return { series: `old:${m[2] ?? ''}`, chapter: Number(m[1]) };
  m = /^G([A-Z])(\d{2})(\d{4})$/.exec(up);
  if (m) return { series: `new:${m[1] ?? ''}:${m[3] ?? ''}`, chapter: Number(m[2]) };
  return null;
}

function multiMap<T>(items: Iterable<T>, key: (t: T) => string | null): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const t of items) {
    const k = key(t);
    if (k === null) continue;
    const list = map.get(k);
    if (list) list.push(t);
    else map.set(k, [t]);
  }
  return map;
}

/**
 * Groups the non-excluded files into units that must stay together (same day, same name prefix).
 * Excluded files (junk, proxies, thumbnails, system) are not grouped; they are only counted.
 */
export function groupItems(
  entries: readonly ScanEntry[],
  classifications: readonly Classification[] = entries.map(classify),
): MediaGroup[] {
  if (classifications.length !== entries.length) {
    throw new DitError('INVALID_INPUT', 'entries and classifications differ in length', {
      entries: entries.length,
      classifications: classifications.length,
    });
  }
  const items: Item[] = [];
  entries.forEach((e, i) => {
    const c = classifications[i];
    if (c === undefined || c.excludeReason !== undefined) return;
    items.push({ e, c, dirStem: `${dirOf(e.relPath)}|${stemOf(e.name).toLowerCase()}` });
  });
  items.sort(byRel);

  const drafts: Draft[] = [];
  const used = new Set<Item>();
  const add = (kind: MediaGroupKind, members: Item[], unitRoot: string | null = null): void => {
    for (const m of members) used.add(m);
    drafts.push({ kind, members, unitRoot, sequenceId: null });
  };

  // 1. Structured clips (RED .RDC folder, Panasonic P2 clip): copied as a unit with their folder.
  const units = multiMap(items, (it) => {
    const u = structuredUnitOf(it.e.relPath);
    if (u === null) return null;
    if (u.kind === 'red') return u.unitRoot;
    const stem = stemOf(it.e.name);
    // P2 links a clip's files by the 6-character clip id (audio adds a 2-digit channel).
    return `${u.unitRoot}|${stem.length >= 6 ? stem.slice(0, 6).toLowerCase() : it.e.relPath}`;
  });
  for (const [, members] of units) {
    const first = members[0];
    if (first === undefined) continue;
    const unitRoot = structuredUnitOf(first.e.relPath)?.unitRoot ?? null;
    const primary = members.find((m) => m.c.role === 'primary') ?? first;
    add('structured-clip', [primary, ...members.filter((m) => m !== primary)], unitRoot);
  }

  const free = (): Item[] => items.filter((it) => !used.has(it) && it.c.role !== 'sidecar');
  const videos = (): Item[] => free().filter((it) => it.c.category === 'video');

  // 2. GoPro chapters.
  const chapterSets = multiMap(videos(), (it) => {
    const g = goproChapter(stemOf(it.e.name));
    return g === null ? null : `${dirOf(it.e.relPath)}|${it.e.ext}|${g.series}`;
  });
  for (const [, members] of chapterSets) {
    if (members.length < 2) continue;
    const ch = (it: Item): number => goproChapter(stemOf(it.e.name))?.chapter ?? 0;
    add(
      'chapters',
      [...members].sort((a, b) => ch(a) - ch(b)),
    );
  }

  // 3. Generic FAT32 4 GB splits: consecutive numbers, every chunk but the last near 4 GiB.
  const splitSeries = multiMap(videos(), (it) => {
    const n = numbered(stemOf(it.e.name));
    return n === null ? null : `${dirOf(it.e.relPath)}|${it.e.ext}|${n.prefix}|${String(n.width)}`;
  });
  for (const [, series] of splitSeries) {
    const num = (it: Item): number => numbered(stemOf(it.e.name))?.num ?? 0;
    const byNum = new Map(series.map((it) => [num(it), it]));
    for (const start of [...series].sort((a, b) => num(a) - num(b))) {
      if (used.has(start)) continue;
      const chain = [start];
      let cur = start;
      for (;;) {
        const next = byNum.get(num(cur) + 1);
        const isFullChunk = cur.e.sizeBytes >= SPLIT_MIN_BYTES && cur.e.sizeBytes < SPLIT_MAX_BYTES;
        if (next === undefined || used.has(next) || !isFullChunk) break;
        if (next.e.mtimeMs < cur.e.mtimeMs - 2000) break; // a later chunk is finished later
        chain.push(next);
        cur = next;
      }
      if (chain.length >= 2) add('chapters', chain);
    }
  }

  // 4. Insta360 lens pairs: `…_00_nnn` (primary) with `…_10_nnn`.
  const byDirStemExt = new Map(free().map((it) => [`${it.dirStem}|${it.e.ext}`, it]));
  for (const it of free()) {
    const m = /^(.*)_00_(\d+)$/.exec(stemOf(it.e.name));
    if (m === null || used.has(it)) continue;
    const partnerStem = `${m[1] ?? ''}_10_${m[2] ?? ''}`.toLowerCase();
    const partner = byDirStemExt.get(`${dirOf(it.e.relPath)}|${partnerStem}|${it.e.ext}`);
    if (partner !== undefined && !used.has(partner)) add('insta360-pair', [it, partner]);
  }

  // 5. RAW + JPEG/HEIF with the same name in the same folder.
  const photoSets = multiMap(
    free().filter((it) => it.c.category === 'photo'),
    (it) => it.dirStem,
  );
  for (const [, members] of photoSets) {
    const raws = members.filter((m) => RAW_EXTS.has(m.e.ext));
    const others = members.filter((m) => !RAW_EXTS.has(m.e.ext));
    if (raws.length > 0 && others.some((m) => JPEG_EXTS.has(m.e.ext) || HEIF_EXTS.has(m.e.ext))) {
      add('raw-jpeg', [...raws, ...others]);
    }
  }

  // 6. Live Photos: HEIC + short MOV with the same name (they stay together in Photos).
  const movs = new Map(
    videos()
      .filter((it) => it.e.ext === 'mov' && it.e.sizeBytes <= LIVE_PHOTO_MAX_MOV_BYTES)
      .map((it) => [it.dirStem, it]),
  );
  for (const it of free()) {
    if (!HEIF_EXTS.has(it.e.ext) || used.has(it)) continue;
    const mov = movs.get(it.dirStem);
    if (mov !== undefined && !used.has(mov)) add('live-photo', [it, mov]);
  }

  // 7. Everything else is a single.
  for (const it of free()) add('single', [it]);

  // 8. Sidecars join the group of their primary; orphans become singles.
  const byStem = new Map<string, Draft[]>();
  for (const d of drafts) {
    if (d.unitRoot !== null) continue;
    for (const m of d.members) {
      const list = byStem.get(m.dirStem);
      if (list === undefined) byStem.set(m.dirStem, [d]);
      else if (!list.includes(d)) list.push(d);
    }
  }
  const byName = new Map<string, Draft>();
  for (const d of drafts) {
    if (d.unitRoot !== null) continue;
    for (const m of d.members) byName.set(`${dirOf(m.e.relPath)}|${m.e.name.toLowerCase()}`, d);
  }
  const find = (dirStem: string, prefer: Category): Draft | undefined => {
    const list = byStem.get(dirStem) ?? [];
    return list.find((d) => primaryOf(d).c.category === prefer) ?? list[0];
  };
  for (const sc of items.filter((it) => !used.has(it) && it.c.role === 'sidecar')) {
    const dir = dirOf(sc.e.relPath);
    const stem = stemOf(sc.e.name);
    let target: Draft | undefined;
    if (sc.e.ext === 'xmp') {
      // `DSC0001.ARW.xmp` names its file exactly; `DSC0001.xmp` matches by stem.
      target = byName.get(`${dir}|${stem.toLowerCase()}`) ?? find(sc.dirStem, 'photo');
    } else {
      const sony = SONY_XML_SIDECAR.exec(sc.e.name);
      const base = sony?.[1] ?? stem;
      target = find(`${dir}|${base.toLowerCase()}`, 'video');
    }
    used.add(sc);
    if (target === undefined) {
      drafts.push({ kind: 'single', members: [sc], unitRoot: null, sequenceId: null });
    } else {
      target.members.push(sc);
      if (target.kind === 'single') target.kind = 'sidecar-bundle';
    }
  }

  // 9. Burst / timelapse runs: flag only (v1 does not create subfolders).
  const draftOf = new Map<Item, Draft>();
  for (const d of drafts) for (const m of d.members) draftOf.set(m, d);
  const jpegSeries = multiMap(
    items.filter((it) => JPEG_EXTS.has(it.e.ext) && draftOf.get(it)?.unitRoot === null),
    (it) => {
      const n = numbered(stemOf(it.e.name));
      return n === null ? null : `${dirOf(it.e.relPath)}|${n.prefix}|${String(n.width)}`;
    },
  );
  for (const [, series] of jpegSeries) {
    const num = (it: Item): number => numbered(stemOf(it.e.name))?.num ?? 0;
    const sorted = [...series].sort((a, b) => num(a) - num(b));
    let run: Item[] = [];
    const flush = (): void => {
      if (run.length >= BURST_MIN_COUNT) {
        const sequenceId = run[0]?.e.relPath ?? null;
        for (const it of run) {
          const d = draftOf.get(it);
          if (d !== undefined) d.sequenceId = sequenceId;
        }
      }
      run = [];
    };
    for (const it of sorted) {
      const prev = run.at(-1);
      const continues =
        prev !== undefined &&
        num(it) === num(prev) + 1 &&
        Math.abs(it.e.mtimeMs - prev.e.mtimeMs) <= BURST_MAX_GAP_MS;
      if (!continues) flush();
      run.push(it);
    }
    flush();
  }

  return drafts
    .map((d): MediaGroup => {
      const primary = primaryOf(d);
      const rest = d.members.slice(1);
      const ordered = d.kind === 'chapters' ? d.members : [primary, ...rest.sort(byRel)];
      return {
        groupId: primary.e.relPath,
        kind: d.kind,
        members: ordered.map((m) => m.e.relPath),
        primary: primary.e.relPath,
        unitRoot: d.unitRoot,
        flags: d.sequenceId === null ? [] : ['burst-sequence'],
        sequenceId: d.sequenceId,
      };
    })
    .sort((a, b) => cmp(a.primary, b.primary));
}
