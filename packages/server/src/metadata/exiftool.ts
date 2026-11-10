import fs from 'node:fs/promises';
import nodePath from 'node:path';
import { ExifTool, type ExifToolOptions } from 'exiftool-vendored';
import { DitError } from '../errors/index.js';
import { failedRecord, toMetadataRecord, type MetadataRecord } from './record.js';

/**
 * exiftool-vendored constructor options (docs/research/video-createdate.md §4.4): every time zone heuristic
 * off so zoneless values stay zoneless, no MWG merging of OffsetTime into DateTimeOriginal, no `-fast`
 * (it skips the Insta360 trailer; `-fast2` would also drop the MakerNotes serial). Read-only: no write args.
 */
export const EXIFTOOL_OPTIONS = {
  maxProcs: 4,
  minDelayBetweenSpawnMillis: 0,
  defaultVideosToUTC: false,
  backfillTimezones: false,
  inferTimezoneFromDatestamps: false,
  inferTimezoneFromTimeStamp: false,
  preferTimezoneInferenceFromGps: false,
  geolocation: false,
  adjustTimeZoneIfDaylightSavings: () => undefined,
  useMWG: false,
  keepUTCTime: true,
  forceWrite: false,
  readArgs: [],
  writeArgs: [],
} as const satisfies Partial<ExifToolOptions>;

/** The minimal tag set, group-qualified raw output. `#` = numeric value. */
export const READ_TAGS = [
  '-Make',
  '-Model',
  '-SerialNumber',
  '-InternalSerialNumber',
  '-DateTimeOriginal',
  '-OffsetTimeOriginal',
  '-SubSecTimeOriginal',
  '-GPSDateTime',
  '-GPSDateStamp',
  '-GPSTimeStamp',
  '-GPSLatitude#',
  '-GPSLongitude#',
  '-QuickTime:CreateDate',
  '-QuickTime:MediaCreateDate',
  '-Keys:CreationDate',
  // Sony NRT XML: embedded in the MP4 (XML group) and as a standalone M01.XML sidecar (XMP group).
  '-XML:CreationDateValue',
  '-XML:DeviceManufacturer',
  '-XML:DeviceModelName',
  '-XML:DeviceSerialNo',
  '-XMP:NonRealTimeMetaCreationDateValue',
  '-XMP:NonRealTimeMetaDeviceManufacturer',
  '-XMP:NonRealTimeMetaDeviceModelName',
  '-XMP:NonRealTimeMetaDeviceSerialNo',
  '-Duration#',
  '-ImageSize#',
  '-ImageWidth',
  '-ImageHeight',
  '-FileModifyDate',
  '-MIMEType',
  '-FileType',
] as const;

export const READ_ARGS: readonly string[] = [
  '-G1',
  '-a',
  '-s',
  '-charset',
  'filename=utf8',
  '-api',
  'KeepUTCTime=1',
  '-api',
  'LargeFileSupport=1',
  ...READ_TAGS,
];

/** Embedded images tried in order for thumbnails; no decoding, no rendering. */
export const PREVIEW_TAGS = ['PreviewImage', 'JpgFromRaw', 'ThumbnailImage'] as const;
export type PreviewTag = (typeof PREVIEW_TAGS)[number];

function isInside(child: string, parent: string): boolean {
  const rel = nodePath.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !nodePath.isAbsolute(rel));
}

/**
 * Read-only ExifTool wrapper with a persistent `-stay_open` process pool (maxProcs 4). Only `readRaw` and
 * binary extraction to a buffer are used against source files; nothing is ever written next to a source.
 * Call `end()` on shutdown.
 */
export class MetadataReader {
  #et: ExifTool | null = null;
  readonly #options: Partial<ExifToolOptions>;

  constructor(
    overrides: Partial<
      Pick<ExifToolOptions, 'maxProcs' | 'exiftoolPath' | 'taskTimeoutMillis'>
    > = {},
  ) {
    this.#options = { ...EXIFTOOL_OPTIONS, ...overrides };
  }

  #tool(): ExifTool {
    this.#et ??= new ExifTool(this.#options);
    return this.#et;
  }

  /** ExifTool version; throws DEPENDENCY_MISSING when it cannot start (e.g. no perl on macOS). */
  async version(): Promise<string> {
    try {
      return await this.#tool().version();
    } catch (err) {
      throw new DitError('DEPENDENCY_MISSING', 'ExifTool cannot be started', {}, { cause: err });
    }
  }

  /** Reads metadata of every path (same order). A per-file failure yields a record with `error`, never a throw. */
  async readMetadata(absPaths: readonly string[]): Promise<MetadataRecord[]> {
    const et = this.#tool();
    const settled = await Promise.allSettled(
      absPaths.map((p) => et.readRaw(p, { readArgs: [...READ_ARGS] })),
    );
    return settled.map((r, i) => {
      const path = absPaths[i] ?? '';
      if (r.status === 'rejected') {
        return failedRecord(path, r.reason instanceof Error ? r.reason.message : String(r.reason));
      }
      return toMetadataRecord(path, r.value as unknown as Record<string, unknown>);
    });
  }

  /**
   * Writes the embedded preview of `absPath` to `outFile` (JPEG bytes as stored, no decoding). Returns the tag
   * used, or null when the file has no embedded image. `outFile` must not exist and must not be in the source's
   * folder (G1: never write next to a source); parent folders are created.
   */
  async extractPreview(absPath: string, outFile: string): Promise<PreviewTag | null> {
    const src = nodePath.resolve(absPath);
    const dest = nodePath.resolve(outFile);
    if (isInside(dest, nodePath.dirname(src))) {
      throw new DitError(
        'SOURCE_WRITE_FORBIDDEN',
        'Preview output must not be written next to the source',
        {
          source: src,
          outFile: dest,
        },
      );
    }
    const et = this.#tool();
    for (const tag of PREVIEW_TAGS) {
      let buf: Buffer;
      try {
        buf = await et.extractBinaryTagToBuffer(tag, src);
      } catch {
        continue;
      }
      if (buf.length === 0) continue;
      await fs.mkdir(nodePath.dirname(dest), { recursive: true });
      await fs.writeFile(dest, buf, { flag: 'wx' });
      return tag;
    }
    return null;
  }

  async end(): Promise<void> {
    const et = this.#et;
    this.#et = null;
    if (et !== null) await et.end();
  }
}
