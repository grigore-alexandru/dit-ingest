import type {
  Category,
  Classification,
  ClassificationFlag,
  ExcludeReason,
  FileRole,
  ScanEntry,
} from '@dit/shared';

/** Camera RAW formats (spec "Tipuri de fișiere și clasificare"). */
export const RAW_EXTS: ReadonlySet<string> = new Set([
  'arw',
  'cr3',
  'cr2',
  'nef',
  'raf',
  'dng',
  'rw2',
]);
export const JPEG_EXTS: ReadonlySet<string> = new Set(['jpg', 'jpeg']);
export const HEIF_EXTS: ReadonlySet<string> = new Set(['heic', 'hif']);
export const PHOTO_EXTS: ReadonlySet<string> = new Set([...RAW_EXTS, ...JPEG_EXTS, ...HEIF_EXTS]);
export const VIDEO_EXTS: ReadonlySet<string> = new Set([
  'mp4',
  'mov',
  'mxf',
  'braw',
  'mts',
  'insv',
]);
export const AUDIO_EXTS: ReadonlySet<string> = new Set(['wav', 'mp3']);

const JUNK_NAMES: ReadonlySet<string> = new Set([
  '.ds_store',
  'thumbs.db',
  // macOS Spotlight markers written onto removable media
  '.metadata_never_index',
  '.metadata_never_index_unless_rootfs',
  '.metadata_direct_scope_only',
]);
const PROXY_EXTS: ReadonlySet<string> = new Set(['lrv', 'lrf']);
const THUMBNAIL_EXTS: ReadonlySet<string> = new Set(['thm']);
/** Folders that only hold camera-generated thumbnails (Sony XAVC THMBNL, AVCHD AVCHDTN). */
const THUMBNAIL_DIRS: ReadonlySet<string> = new Set(['thmbnl', 'avchdtn']);
/** Camera database / index files (Canon CTG, Sony BIN/AVINDEX, AVCHD CPI/MPL/BDM). */
const SYSTEM_EXTS: ReadonlySet<string> = new Set(['ctg', 'bin', 'cpi', 'mpl', 'bdm']);
const SYSTEM_DIRS: ReadonlySet<string> = new Set(['avindex', 'clipinf', 'playlist', 'avf_info']);
const SYSTEM_NAMES: ReadonlySet<string> = new Set(['mediapro.xml']);
/** Panasonic P2 sub-folders of CONTENTS. */
const P2_DIRS: ReadonlySet<string> = new Set(['video', 'audio', 'clip', 'icon', 'proxy', 'voice']);

/** Sony XDCAM/XAVC clip metadata sidecar: `C0001M01.XML` → primary stem `C0001`. */
export const SONY_XML_SIDECAR = /^(.+)M01\.xml$/i;
/** Sony XAVC proxy: `SUB/C0001S03.MP4`. */
const SONY_PROXY = /S03\.mp4$/i;

export type StructuredUnit =
  | { kind: 'red'; unitRoot: string } // relPath of the `.RDC` folder
  | { kind: 'p2'; unitRoot: string; subDir: string }; // relPath of CONTENTS; subDir lowercase

/** Stem of a file name: everything before the last dot (the whole name if there is none). */
export function stemOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

export function dirOf(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  return slash < 0 ? '' : relPath.slice(0, slash);
}

/**
 * Detects files that belong to a format which breaks when flattened (RED `.RDC`, Panasonic P2
 * `CONTENTS/{VIDEO,AUDIO,CLIP,…}`). Such files are copied as a unit, never excluded.
 */
export function structuredUnitOf(relPath: string): StructuredUnit | null {
  const segs = relPath.split('/');
  const dirSegs = segs.slice(0, -1);
  for (let i = 0; i < dirSegs.length; i++) {
    const seg = (dirSegs[i] ?? '').toLowerCase();
    if (seg.endsWith('.rdc') && seg.length > 4) {
      return { kind: 'red', unitRoot: segs.slice(0, i + 1).join('/') };
    }
    const next = dirSegs[i + 1]?.toLowerCase();
    if (seg === 'contents' && next !== undefined && P2_DIRS.has(next)) {
      return { kind: 'p2', unitRoot: segs.slice(0, i + 1).join('/'), subDir: next };
    }
  }
  return null;
}

function result(category: Category, role: FileRole, excludeReason?: ExcludeReason): Classification {
  return excludeReason === undefined
    ? { category, role, flags: [] }
    : { category, role, excludeReason, flags: [] };
}

function classifyByRules(entry: ScanEntry): Classification {
  const lowerName = entry.name.toLowerCase();
  const { ext } = entry;
  const dirSegs = entry.relPath.toLowerCase().split('/').slice(0, -1);
  const parentDir = dirSegs.at(-1) ?? '';

  // Junk: AppleDouble `._*`, Finder and Explorer metadata.
  if (lowerName.startsWith('._') || JUNK_NAMES.has(lowerName))
    return result('other', 'junk', 'junk');

  // Structured clips are copied whole, so nothing inside them is excluded.
  const unit = structuredUnitOf(entry.relPath);
  if (unit !== null) {
    const isPrimary =
      unit.kind === 'red' ? ext === 'r3d' : unit.subDir === 'video' && ext === 'mxf';
    return result('video', isPrimary ? 'primary' : 'sidecar');
  }

  // Proxies: GoPro .LRV, DJI .LRF, Sony SUB/…S03.MP4.
  if (PROXY_EXTS.has(ext) || (parentDir === 'sub' && SONY_PROXY.test(entry.name))) {
    return result('video', 'proxy', 'proxy');
  }

  // Thumbnails and camera system files.
  if (THUMBNAIL_EXTS.has(ext) || dirSegs.some((d) => THUMBNAIL_DIRS.has(d))) {
    return result('other', 'thumbnail', 'thumbnail');
  }
  if (
    SYSTEM_EXTS.has(ext) ||
    SYSTEM_NAMES.has(lowerName) ||
    dirSegs.some((d) => SYSTEM_DIRS.has(d))
  ) {
    return result('other', 'system', 'system');
  }

  // Useful sidecars: XMP, DJI SRT telemetry, Sony clip XML.
  if (ext === 'xmp') return result('photo', 'sidecar');
  if (ext === 'srt') return result('video', 'sidecar');
  if (SONY_XML_SIDECAR.test(entry.name)) return result('video', 'sidecar');

  if (PHOTO_EXTS.has(ext)) return result('photo', 'primary');
  if (VIDEO_EXTS.has(ext)) return result('video', 'primary');
  if (AUDIO_EXTS.has(ext)) return result('audio', 'primary');

  // Unknown: copied and reported under "Other", never silently ignored.
  return result('other', 'primary');
}

/** Classifies one scanned file by path and name only (pure, no I/O). */
export function classify(entry: ScanEntry): Classification {
  const c = classifyByRules(entry);
  if (c.excludeReason === undefined && entry.sizeBytes === 0) {
    // 0-byte / unfinished files are copied anyway: they may be recoverable later.
    const flags: ClassificationFlag[] = ['zero-bytes', 'possibly-corrupt'];
    return { ...c, flags };
  }
  return c;
}
