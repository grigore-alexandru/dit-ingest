import { DitError } from '../errors/index.js';
import { sanitizeSegment } from './sanitize.js';
import { foldKey, joinExt, nfc, splitExt } from './text.js';

/** Matches an existing `{YYYYMMDD}_{HHMMSS}_{Camera}_` prefix at the start of a name. */
const PREFIX_RE = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})_([^_]+)_(?=.)/u;
const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/u;

function inRange(v: string | undefined, min: number, max: number): boolean {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max;
}

/**
 * Returns the app's prefix (e.g. `20261102_143012_A7IV_`) when `name` already starts with one,
 * so a re-ingested file is not prefixed twice; null otherwise.
 */
export function detectPrefix(name: string): string | null {
  const m = PREFIX_RE.exec(nfc(name));
  if (m === null) return null;
  const valid =
    inRange(m[2], 1, 12) &&
    inRange(m[3], 1, 31) &&
    inRange(m[4], 0, 23) &&
    inRange(m[5], 0, 59) &&
    inRange(m[6], 0, 59);
  return valid ? m[0] : null;
}

/** Camera label as used inside file names: sanitized, `_` and whitespace become `-` (keeps the prefix parseable). */
export function cameraNamePart(label: string): string {
  const clean = sanitizeSegment(label.trim()).value.replace(/[_\s]+/gu, '-');
  return clean === '' || clean === '-' ? 'Unknown' : clean;
}

/**
 * `{YYYYMMDD}_{HHMMSS}_{Camera}_` from the capture time in the project's local zone, given as a
 * wall-clock `YYYY-MM-DDTHH:mm:ss[.fff]` (the actual capture time, not cutoff-shifted).
 */
export function buildPrefix(captureLocal: string, camera: string): string {
  const m = LOCAL_DATE_TIME.exec(captureLocal);
  const ok =
    m !== null &&
    inRange(m[2], 1, 12) &&
    inRange(m[3], 1, 31) &&
    inRange(m[4], 0, 23) &&
    inRange(m[5], 0, 59) &&
    inRange(m[6], 0, 59);
  if (!ok) {
    throw new DitError('INVALID_INPUT', `Invalid local capture time "${captureLocal}"`, {
      value: captureLocal,
    });
  }
  const [, y, mo, d, h, mi, s] = m;
  return `${y ?? ''}${mo ?? ''}${d ?? ''}_${h ?? ''}${mi ?? ''}${s ?? ''}_${cameraNamePart(camera)}_`;
}

export interface FileNameResult {
  /** Final file name (sanitized, NFC). */
  name: string;
  /** Prefix carried by the name (added or detected), null when renaming is off. */
  prefix: string | null;
  prefixAdded: boolean;
  /** Visible sanitization notes. */
  notes: string[];
}

function finish(raw: string, prefix: string | null, prefixAdded: boolean): FileNameResult {
  const clean = sanitizeSegment(raw);
  return { name: clean.value, prefix, prefixAdded, notes: clean.note === null ? [] : [clean.note] };
}

export interface FileNameRequest {
  originalName: string;
  /** Local capture time in the project zone, `YYYY-MM-DDTHH:mm:ss[.fff]`. */
  captureLocal: string;
  camera: string;
  /** Rename toggle (project setting `renameFiles`, default true). */
  rename: boolean;
}

/**
 * `{YYYYMMDD}_{HHMMSS}_{Camera}_{OriginalName}.{ext}`; the original stem and extension case are kept.
 * A name that already carries a prefix is left as is.
 */
export function buildFileName(req: FileNameRequest): FileNameResult {
  const original = nfc(req.originalName);
  if (!req.rename) return finish(original, null, false);
  const existing = detectPrefix(original);
  if (existing !== null) return finish(original, existing, false);
  const prefix = buildPrefix(req.captureLocal, req.camera);
  const { stem, ext } = splitExt(original);
  return finish(joinExt(`${prefix}${stem}`, ext), prefix, true);
}

/**
 * Sidecars (XMP, SRT, Sony `M01.XML`, the JPEG of a RAW pair) get exactly the prefix of their
 * primary so they stay linked. Renaming off (prefix null) keeps the original name.
 */
export function buildSidecarName(
  primaryPrefix: string | null,
  sidecarOriginalName: string,
): FileNameResult {
  const original = nfc(sidecarOriginalName);
  if (primaryPrefix === null) return finish(original, null, false);
  if (foldKey(original).startsWith(foldKey(primaryPrefix)))
    return finish(original, primaryPrefix, false);
  const existing = detectPrefix(original);
  if (existing !== null) return finish(original, existing, false);
  return finish(`${primaryPrefix}${original}`, primaryPrefix, true);
}
