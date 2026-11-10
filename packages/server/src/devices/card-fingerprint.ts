import fs from 'node:fs';
import nodePath from 'node:path';
import type { CardFingerprint, VolumeInfo } from '@dit/shared';

/** One-shot hash of a buffer as lowercase hex (xxh128 in production; injected). */
export type HashHex = (data: Uint8Array) => string;

export interface CardListingEntry {
  /** NFC, '/'-separated, relative to the card root. */
  relPath: string;
  size: number;
  /** Integer milliseconds. */
  mtimeMs: number;
}

export const SAMPLE_FILE_COUNT = 8;
export const SAMPLE_BYTES = 1024 * 1024;

/**
 * Names the OS (not the camera) creates on a mounted card. They are left out of the fingerprint so
 * that mounting a card on another computer does not look like "new files".
 */
const OS_NOISE_NAMES = new Set([
  '.spotlight-v100',
  '.fseventsd',
  '.trashes',
  '.temporaryitems',
  '.ds_store',
  'system volume information',
  '$recycle.bin',
  'thumbs.db',
  'desktop.ini',
  '.metadata_never_index',
]);

export function isOsNoise(relPath: string): boolean {
  return relPath.split('/').some((seg) => {
    const s = seg.toLowerCase();
    return OS_NOISE_NAMES.has(s) || s.startsWith('._');
  });
}

const MEDIA_EXTENSIONS = new Set([
  // photo
  'arw',
  'srf',
  'sr2',
  'cr2',
  'cr3',
  'crw',
  'nef',
  'nrw',
  'raf',
  'orf',
  'rw2',
  'pef',
  'dng',
  'srw',
  'x3f',
  'iiq',
  '3fr',
  'jpg',
  'jpeg',
  'heic',
  'heif',
  'hif',
  'tif',
  'tiff',
  'png',
  // video
  'mp4',
  'mov',
  'mxf',
  'mts',
  'm2ts',
  'avi',
  'insv',
  'insp',
  'braw',
  'r3d',
  'crm',
  'mkv',
  '360',
  'lrv',
  // audio
  'wav',
  'bwf',
  'mp3',
  'aac',
  'm4a',
  'flac',
  'aif',
  'aiff',
]);

export function isMediaPath(relPath: string): boolean {
  const ext = nodePath.posix.extname(relPath).slice(1).toLowerCase();
  return MEDIA_EXTENSIONS.has(ext);
}

/** Canonical form of a listing: NFC '/' paths, integer mtimes, OS noise removed, sorted by path. */
export function normalizeListing(entries: readonly CardListingEntry[]): CardListingEntry[] {
  return entries
    .map((e) => ({
      relPath: e.relPath.replace(/\\/g, '/').replace(/^\/+/, '').normalize('NFC'),
      size: e.size,
      mtimeMs: Math.trunc(e.mtimeMs),
    }))
    .filter((e) => e.relPath !== '' && !isOsNoise(e.relPath))
    .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

/** Lines `relPath\tsize\tmtimeMs\n` of a normalized listing (the input of `listingHash`). */
export function listingText(listing: readonly CardListingEntry[]): string {
  return listing.map((e) => `${e.relPath}\t${String(e.size)}\t${String(e.mtimeMs)}\n`).join('');
}

/** The first `SAMPLE_FILE_COUNT` media files in listing order (their heads form `sampleHash`). */
export function samplePaths(listing: readonly CardListingEntry[]): string[] {
  return listing
    .filter((e) => isMediaPath(e.relPath))
    .slice(0, SAMPLE_FILE_COUNT)
    .map((e) => e.relPath);
}

/**
 * Card serial id used for recognition: the volume UUID (macOS VolumeUUID, or the identical UUID
 * Windows derives from an exFAT serial), else `serial:<8 hex>` when only the raw serial is known.
 */
export function cardSerialId(
  volume: Pick<VolumeInfo, 'volumeUuid' | 'volumeSerial'>,
): string | null {
  if (volume.volumeUuid !== null) return volume.volumeUuid.toUpperCase();
  if (volume.volumeSerial !== null) return `serial:${volume.volumeSerial.toUpperCase()}`;
  return null;
}

export interface FingerprintInput {
  volume: Pick<VolumeInfo, 'volumeUuid' | 'volumeSerial' | 'label' | 'capacityBytes'>;
  entries: readonly CardListingEntry[];
  /** Reads up to `maxBytes` from the start of a listed file (read-only). */
  readHead(relPath: string, maxBytes: number): Promise<Uint8Array>;
  hashHex: HashHex;
}

export interface FingerprintResult {
  fingerprint: CardFingerprint;
  listing: CardListingEntry[];
  samplePaths: string[];
}

export async function computeCardFingerprint(input: FingerprintInput): Promise<FingerprintResult> {
  const listing = normalizeListing(input.entries);
  const samples = samplePaths(listing);
  const heads: Uint8Array[] = [];
  for (const p of samples) heads.push(await input.readHead(p, SAMPLE_BYTES));
  const sample = Buffer.concat(
    heads.map((h) => (h.byteLength > SAMPLE_BYTES ? h.subarray(0, SAMPLE_BYTES) : h)),
  );
  return {
    fingerprint: {
      volumeSerial: cardSerialId(input.volume),
      label: input.volume.label,
      capacityBytes: input.volume.capacityBytes,
      listingHash: input.hashHex(Buffer.from(listingText(listing), 'utf8')),
      sampleHash: input.hashHex(sample),
      fileCount: listing.length,
      totalBytes: listing.reduce((s, e) => s + e.size, 0),
    },
    listing,
    samplePaths: samples,
  };
}

export interface DiskListingEntry extends CardListingEntry {
  /** The path as the filesystem spells it (may be NFD on macOS); use it to open the file. */
  osRelPath: string;
}

/** Read-only recursive listing of a card (regular files only; symlinks are not followed). */
export async function listCardFiles(root: string): Promise<DiskListingEntry[]> {
  const out: DiskListingEntry[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const d of dirents) {
      const childRel = rel === '' ? d.name : `${rel}/${d.name}`;
      if (isOsNoise(childRel.normalize('NFC'))) continue;
      const abs = nodePath.join(dir, d.name);
      if (d.isDirectory()) await walk(abs, childRel);
      else if (d.isFile()) {
        const st = await fs.promises.lstat(abs);
        out.push({
          relPath: childRel.normalize('NFC'),
          osRelPath: childRel,
          size: st.size,
          mtimeMs: Math.trunc(st.mtimeMs),
        });
      }
    }
  };
  await walk(root, '');
  return out;
}

/** Reads the first `maxBytes` of `root/osRelPath` through a read-only handle. */
export async function readFileHead(
  root: string,
  osRelPath: string,
  maxBytes: number,
): Promise<Uint8Array> {
  const handle = await fs.promises.open(nodePath.join(root, ...osRelPath.split('/')), 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    let total = 0;
    while (total < maxBytes) {
      const { bytesRead } = await handle.read(buf, total, maxBytes - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return buf.subarray(0, total);
  } finally {
    await handle.close();
  }
}
