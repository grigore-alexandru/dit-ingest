import type { CaptureMeta } from '../time/index.js';
import { parseMetaDateTime, wallMinusOffsetMs } from '../time/parse.js';

/**
 * Raw metadata of one file as read by ExifTool (no time zone inference, no parsing beyond numbers).
 * Date fields are the exact ExifTool strings; the time model interprets them.
 */
export interface MetadataRecord extends CaptureMeta {
  /** Absolute path as given to `readMetadata`. */
  path: string;
  mimeType: string | null;
  fileType: string | null;
  width: number | null;
  height: number | null;
  gps: { lat: number; lon: number } | null;
  /** ExifTool errors for this file; a non-null `error` means the read failed and every field is null. */
  error: string | null;
  warnings: string[];
}

type RawTags = Readonly<Record<string, unknown>>;

function asString(v: unknown): string | null {
  if (typeof v === 'string') return v.trim() === '' ? null : v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function asNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * First present value among candidate keys. `Group:Tag` matches exactly; `*:Tag` matches the tag in any group
 * except `Composite` (ExifTool composites may be approximations, e.g. GPSDateTime from CreateDate).
 */
function pick(raw: RawTags, candidates: readonly string[]): unknown {
  const keys = Object.keys(raw);
  for (const c of candidates) {
    if (c.startsWith('*:')) {
      const suffix = c.slice(1);
      const key = keys.find(
        (k) =>
          k.endsWith(suffix) &&
          !k.startsWith('Composite:') &&
          k.indexOf(':') === k.length - suffix.length,
      );
      if (key !== undefined && raw[key] !== undefined && raw[key] !== null && raw[key] !== '')
        return raw[key];
    } else if (raw[c] !== undefined && raw[c] !== null && raw[c] !== '') {
      return raw[c];
    }
  }
  return null;
}

const str = (raw: RawTags, ...c: string[]): string | null => asString(pick(raw, c));
const num = (raw: RawTags, ...c: string[]): number | null => asNumber(pick(raw, c));

function gpsDateTime(raw: RawTags): string | null {
  const direct = str(raw, '*:GPSDateTime');
  if (direct !== null) return direct;
  const date = str(raw, 'GPS:GPSDateStamp', '*:GPSDateStamp');
  const time = str(raw, 'GPS:GPSTimeStamp', '*:GPSTimeStamp');
  return date !== null && time !== null ? `${date} ${time}Z` : null;
}

function size(raw: RawTags): { width: number | null; height: number | null } {
  const composite = asString(raw['Composite:ImageSize']);
  const m = composite === null ? null : /^(\d+)[ x](\d+)$/.exec(composite);
  if (m !== null) return { width: Number(m[1]), height: Number(m[2]) };
  return { width: num(raw, '*:ImageWidth'), height: num(raw, '*:ImageHeight') };
}

function messages(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : [];
}

/** A record for a file that could not be read. */
export function failedRecord(path: string, error: string): MetadataRecord {
  return {
    path,
    make: null,
    model: null,
    bodySerial: null,
    isVideo: false,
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
    fileMtimeMs: null,
    mimeType: null,
    fileType: null,
    width: null,
    height: null,
    gps: null,
    error,
    warnings: [],
  };
}

/** Maps ExifTool `readRaw` JSON (`-G1 -a -s`) to a `MetadataRecord`. Pure. */
export function toMetadataRecord(path: string, raw: RawTags): MetadataRecord {
  const mimeType = str(raw, 'File:MIMEType');
  const lat = num(raw, 'GPS:GPSLatitude', '*:GPSLatitude');
  const lon = num(raw, 'GPS:GPSLongitude', '*:GPSLongitude');
  const mtimeRaw = str(raw, 'System:FileModifyDate');
  const mtime = parseMetaDateTime(mtimeRaw);
  const errors = messages(raw.errors);
  return {
    path,
    make: str(
      raw,
      'IFD0:Make',
      '*:Make',
      'XML:DeviceManufacturer',
      'XMP:NonRealTimeMetaDeviceManufacturer',
    ),
    model: str(
      raw,
      'IFD0:Model',
      '*:Model',
      'XML:DeviceModelName',
      'XMP:NonRealTimeMetaDeviceModelName',
    ),
    bodySerial: str(
      raw,
      'ExifIFD:SerialNumber',
      '*:SerialNumber',
      '*:InternalSerialNumber',
      'XML:DeviceSerialNo',
      'XMP:NonRealTimeMetaDeviceSerialNo',
    ),
    isVideo: mimeType?.startsWith('video/') ?? false,
    dateTimeOriginal: str(raw, 'ExifIFD:DateTimeOriginal', '*:DateTimeOriginal'),
    offsetTimeOriginal: str(raw, 'ExifIFD:OffsetTimeOriginal', '*:OffsetTimeOriginal'),
    subSecTimeOriginal: str(raw, 'ExifIFD:SubSecTimeOriginal', '*:SubSecTimeOriginal'),
    gpsDateTime: gpsDateTime(raw),
    quickTimeCreateDate: str(raw, 'QuickTime:CreateDate'),
    quickTimeMediaCreateDate: str(
      raw,
      'QuickTime:MediaCreateDate',
      'Track1:MediaCreateDate',
      '*:MediaCreateDate',
    ),
    keysCreationDate: str(raw, 'Keys:CreationDate'),
    xmlCreationDate: str(raw, 'XML:CreationDateValue', 'XMP:NonRealTimeMetaCreationDateValue'),
    sidecarCreationDate: null,
    durationSec: num(raw, 'QuickTime:Duration', '*:Duration'),
    // FileModifyDate always carries an offset (or Z under KeepUTCTime); a zoneless value is not an instant.
    fileMtimeMs:
      mtime?.offsetMinutes == null ? null : wallMinusOffsetMs(mtime.wall, mtime.offsetMinutes),
    mimeType,
    fileType: str(raw, 'File:FileType'),
    ...size(raw),
    gps: lat !== null && lon !== null ? { lat, lon } : null,
    error: errors.length > 0 && mimeType === null ? errors.join('; ') : null,
    warnings: [...messages(raw.warnings), ...(mimeType === null ? [] : errors)],
  };
}
