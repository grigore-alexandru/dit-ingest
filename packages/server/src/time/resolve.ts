import type { Temporal } from 'temporal-polyfill';
import type {
  CameraClock,
  ProjectSettings,
  TimeConfidence,
  TimeNote,
  TimeProfile,
  TimeResult,
  TimeSource,
} from '@dit/shared';
import { cameraKeyFor, type CameraIdentity } from './camera-key.js';
import { dayFor } from './day.js';
import {
  formatOffset,
  parseMetaDateTime,
  parseOffset,
  parseSubSecMs,
  toIsoUtc,
  wallAsUtcMs,
  wallMinusOffsetMs,
  type ParsedDateTime,
} from './parse.js';
import { checkPlausibility, DEFAULT_IMPLAUSIBLE_MARGIN_DAYS } from './plausibility.js';
import { toZoned, wallInProjectZone, zoneAt } from './zones.js';

/** The raw metadata the time model needs (a subset of the metadata reader's record). All dates are raw strings. */
export interface CaptureMeta extends CameraIdentity {
  isVideo: boolean;
  dateTimeOriginal: string | null;
  offsetTimeOriginal: string | null;
  subSecTimeOriginal: string | null;
  /** True GPS UTC time (never ExifTool's approximated Composite value). */
  gpsDateTime: string | null;
  quickTimeCreateDate: string | null;
  quickTimeMediaCreateDate: string | null;
  /** Apple `Keys:CreationDate`: wall-clock with offset. */
  keysCreationDate: string | null;
  /** Sony NRT XML `CreationDate` embedded in the clip: wall-clock with offset. */
  xmlCreationDate: string | null;
  /** Same value read from the clip's sidecar (`C0001M01.XML`), attached by the grouping step. */
  sidecarCreationDate: string | null;
  durationSec: number | null;
  /** Card-side file modification time (≈ end of recording for video). */
  fileMtimeMs: number | null;
}

export interface ResolveOptions {
  implausibleMarginDays?: number;
}

type TimeProject = Pick<ProjectSettings, 'zones' | 'startDate' | 'endDate' | 'dayCutoff'>;

interface Pick1 {
  epochMs: number;
  source: TimeSource;
  confidence: TimeConfidence;
  wall: Temporal.PlainDateTime | null;
}

const GPS_TOLERANCE_MIN = 2;

function clockTrusted(clock: CameraClock | null): clock is CameraClock {
  return clock !== null && clock.source !== 'default';
}

function clockConfidence(clock: CameraClock): TimeConfidence {
  if (clock.source === 'gps-calibration' || clock.source === 'reference-photo') return 'high';
  return clock.source === 'user' ? 'medium' : 'low';
}

class Ctx {
  readonly notes: TimeNote[] = [];
  constructor(
    readonly clock: CameraClock | null,
    readonly project: TimeProject,
  ) {}

  note(code: TimeNote['code'], detail: string | null = null): void {
    this.notes.push({ code, detail });
  }

  parse(raw: string | null, field: string): ParsedDateTime | null {
    if (raw === null || raw.trim() === '') return null;
    const parsed = parseMetaDateTime(raw);
    if (parsed === null) this.note('invalid-date', `${field}=${raw}`);
    return parsed;
  }

  /** Zoneless wall-clock: camera clock offset if known, else the project zone (low confidence). */
  fromWall(wall: Temporal.PlainDateTime, source: TimeSource): Pick1 {
    if (this.clock !== null) {
      return {
        epochMs: wallMinusOffsetMs(wall, this.clock.offsetMinutes),
        source,
        confidence: clockConfidence(this.clock),
        wall,
      };
    }
    const r = wallInProjectZone(wall, this.project);
    this.note('assumed-project-zone', r.zone);
    if (r.ambiguous) this.note('dst-ambiguous', `${wall.toString()} in ${r.zone}`);
    return { epochMs: r.epochMs, source, confidence: 'low', wall };
  }

  /**
   * Wall-clock with the camera's own offset. The offset reflects the camera's zone menu, not necessarily the
   * clock (research §5): a trusted declared camera clock that disagrees wins and the override is noted.
   */
  fromZonedWall(
    p: ParsedDateTime & { offsetMinutes: number },
    source: TimeSource,
    overrideSource: TimeSource,
  ): Pick1 {
    if (clockTrusted(this.clock) && this.clock.offsetMinutes !== p.offsetMinutes) {
      this.note(
        'embedded-offset-overridden',
        `embedded ${formatOffset(p.offsetMinutes)}, camera clock ${formatOffset(this.clock.offsetMinutes)} (${this.clock.source})`,
      );
      return {
        epochMs: wallMinusOffsetMs(p.wall, this.clock.offsetMinutes),
        source: overrideSource,
        confidence: clockConfidence(this.clock),
        wall: p.wall,
      };
    }
    return {
      epochMs: wallMinusOffsetMs(p.wall, p.offsetMinutes),
      source,
      confidence: 'high',
      wall: p.wall,
    };
  }
}

function withOffset(p: ParsedDateTime | null): (ParsedDateTime & { offsetMinutes: number }) | null {
  return p !== null && p.offsetMinutes !== null
    ? { wall: p.wall, offsetMinutes: p.offsetMinutes }
    : null;
}

function fromGps(meta: CaptureMeta, ctx: Ctx): Pick1 | null {
  const gps = ctx.parse(meta.gpsDateTime, 'GPSDateTime');
  if (gps === null) return null;
  // GPS time is UTC by definition, also when ExifTool prints it without a zone.
  const epochMs = wallMinusOffsetMs(gps.wall, gps.offsetMinutes ?? 0);
  const dto = parseMetaDateTime(meta.dateTimeOriginal);
  if (dto !== null) {
    const implied = (wallAsUtcMs(dto.wall) - epochMs) / 60_000;
    const quarter = Math.round(implied / 15) * 15;
    if (Math.abs(implied - quarter) > GPS_TOLERANCE_MIN) {
      ctx.note('gps-clock-disagreement', `camera clock − GPS = ${implied.toFixed(1)} min`);
    }
    if (ctx.clock !== null && Math.abs(implied - ctx.clock.offsetMinutes) > GPS_TOLERANCE_MIN) {
      ctx.note(
        'clock-offset-disagrees-with-gps',
        `declared ${formatOffset(ctx.clock.offsetMinutes)}, GPS measures ${implied.toFixed(1)} min`,
      );
    }
  }
  return { epochMs, source: 'gps', confidence: 'high', wall: null };
}

function fromDateTimeOriginal(meta: CaptureMeta, ctx: Ctx): Pick1 | null {
  const dto = ctx.parse(meta.dateTimeOriginal, 'DateTimeOriginal');
  if (dto === null) return null;
  const subSec = dto.wall.millisecond === 0 ? parseSubSecMs(meta.subSecTimeOriginal) : null;
  const embedded = parseOffset(meta.offsetTimeOriginal) ?? dto.offsetMinutes;
  const r =
    embedded !== null
      ? ctx.fromZonedWall(
          { wall: dto.wall, offsetMinutes: embedded },
          'exif-offset',
          'exif-camera-offset',
        )
      : ctx.fromWall(dto.wall, 'exif-camera-offset');
  return subSec === null ? r : { ...r, epochMs: r.epochMs + subSec };
}

function fromVideoZoned(meta: CaptureMeta, ctx: Ctx): Pick1 | null {
  const zoned =
    withOffset(ctx.parse(meta.keysCreationDate, 'Keys:CreationDate')) ??
    withOffset(ctx.parse(meta.xmlCreationDate, 'XML:CreationDate'));
  return zoned === null ? null : ctx.fromZonedWall(zoned, 'video-local', 'video-local');
}

/** The camera's own zone setting, when any field of the file (or its sidecar) reveals it. */
function cameraZone(meta: CaptureMeta): number | null {
  for (const raw of [meta.keysCreationDate, meta.xmlCreationDate, meta.sidecarCreationDate]) {
    const off = parseMetaDateTime(raw)?.offsetMinutes ?? null;
    if (off !== null) return off;
  }
  return parseOffset(meta.offsetTimeOriginal);
}

function fromVideoCreateDate(meta: CaptureMeta, profile: TimeProfile, ctx: Ctx): Pick1 | null {
  const create =
    ctx.parse(meta.quickTimeCreateDate, 'QuickTime:CreateDate') ??
    ctx.parse(meta.quickTimeMediaCreateDate, 'QuickTime:MediaCreateDate');
  if (create === null) return null;

  let endShiftMs = 0;
  if (profile.createDateAt === 'end' && meta.durationSec !== null && meta.durationSec > 0) {
    endShiftMs = Math.round(meta.durationSec * 1000);
    ctx.note('end-time-adjusted', `${meta.durationSec.toFixed(3)} s`);
  }
  // A camera-UTC value may carry an explicit `Z` (e.g. CR3 under KeepUTCTime); it is still camera-UTC.
  const asUtcMs = wallMinusOffsetMs(create.wall, create.offsetMinutes ?? 0) - endShiftMs;

  const asCameraUtc = (): Pick1 => {
    const zCam = cameraZone(meta);
    if (clockTrusted(ctx.clock) && zCam !== null && zCam !== ctx.clock.offsetMinutes) {
      // value = W − Z_cam; the real UTC is W − clock = value + Z_cam − clock.
      ctx.note(
        'camera-zone-corrected',
        `camera zone ${formatOffset(zCam)}, clock ${formatOffset(ctx.clock.offsetMinutes)}`,
      );
      return {
        epochMs: asUtcMs + (zCam - ctx.clock.offsetMinutes) * 60_000,
        source: 'video-utc',
        confidence: clockConfidence(ctx.clock),
        wall: create.wall,
      };
    }
    if (ctx.clock !== null && ctx.clock.offsetMinutes !== 0) {
      // Double-correction guard: the camera already subtracted its zone; never subtract the clock offset again.
      ctx.note(
        'camera-utc-not-shifted',
        `camera clock ${formatOffset(ctx.clock.offsetMinutes)} not applied`,
      );
    }
    return {
      epochMs: asUtcMs,
      source: 'video-utc',
      confidence: zCam !== null ? 'high' : 'medium',
      wall: create.wall,
    };
  };
  const asWallClock = (): Pick1 => {
    const r = ctx.fromWall(create.wall, 'video-local');
    return {
      ...r,
      epochMs: r.epochMs - endShiftMs,
      confidence: r.confidence === 'high' ? 'medium' : r.confidence,
    };
  };

  switch (profile.videoCreateDate) {
    case 'true-utc':
      return { epochMs: asUtcMs, source: 'video-utc', confidence: 'high', wall: create.wall };
    case 'camera-utc':
      return asCameraUtc();
    case 'wall-clock':
      return asWallClock();
    case 'ambiguous': {
      const a: Pick1 = {
        epochMs: asUtcMs,
        source: 'video-utc',
        confidence: 'low',
        wall: create.wall,
      };
      const b: Pick1 = { ...asWallClock(), confidence: 'low' };
      let chosen = a;
      if (meta.fileMtimeMs !== null) {
        const ref = meta.fileMtimeMs - Math.round((meta.durationSec ?? 0) * 1000);
        chosen = Math.abs(b.epochMs - ref) < Math.abs(a.epochMs - ref) ? b : a;
      }
      ctx.note('ambiguous-video-time', `chose ${chosen === a ? 'UTC' : 'wall-clock'} reading`);
      if (
        dayFor(toIsoUtc(a.epochMs), ctx.project).isoDate !==
        dayFor(toIsoUtc(b.epochMs), ctx.project).isoDate
      ) {
        ctx.note('ambiguous-video-day', `${toIsoUtc(a.epochMs)} vs ${toIsoUtc(b.epochMs)}`);
      }
      return chosen;
    }
  }
}

function fromSidecar(meta: CaptureMeta, ctx: Ctx): Pick1 | null {
  const p = ctx.parse(meta.sidecarCreationDate, 'sidecar CreationDate');
  if (p === null) return null;
  const zoned = withOffset(p);
  return zoned !== null
    ? ctx.fromZonedWall(zoned, 'sidecar', 'sidecar')
    : ctx.fromWall(p.wall, 'sidecar');
}

function fromMtime(meta: CaptureMeta, ctx: Ctx): Pick1 | null {
  if (meta.fileMtimeMs === null) return null;
  const shift = meta.isVideo && meta.durationSec !== null ? Math.round(meta.durationSec * 1000) : 0;
  ctx.note('mtime-fallback', meta.isVideo ? 'mtime ≈ end of recording; duration subtracted' : null);
  return { epochMs: meta.fileMtimeMs - shift, source: 'file-mtime', confidence: 'low', wall: null };
}

/**
 * Real capture time of a file, following the spec priority:
 * GPS → DateTimeOriginal+Offset → DateTimeOriginal + camera offset → video CreateDate per maker profile
 * (zoned companions first; UTC vs wall-clock without double correction) → sidecar → file mtime (low).
 * Real UTC = file wall-clock − camera clock offset; the project zone segment active at that instant gives `local`.
 */
export function resolveCaptureTime(
  meta: CaptureMeta,
  profile: TimeProfile,
  cameraClock: CameraClock | null,
  project: TimeProject,
  options: ResolveOptions = {},
): TimeResult {
  const ctx = new Ctx(cameraClock, project);
  const cameraKey = cameraClock?.cameraKey ?? cameraKeyFor(meta);
  const picked =
    fromGps(meta, ctx) ??
    fromDateTimeOriginal(meta, ctx) ??
    (meta.isVideo
      ? (fromVideoZoned(meta, ctx) ?? fromVideoCreateDate(meta, profile, ctx))
      : null) ??
    fromSidecar(meta, ctx) ??
    fromMtime(meta, ctx);

  if (picked === null) {
    ctx.note('no-date');
    return {
      utc: null,
      local: null,
      zone: null,
      source: null,
      confidence: 'none',
      cameraKey,
      implausible: false,
      notes: ctx.notes,
    };
  }

  const zone = zoneAt(picked.epochMs, project);
  const plausibility = checkPlausibility(
    picked.epochMs,
    picked.wall,
    project,
    options.implausibleMarginDays ?? DEFAULT_IMPLAUSIBLE_MARGIN_DAYS,
  );
  const implausible = plausibility.length > 0;
  return {
    utc: toIsoUtc(picked.epochMs),
    local: toZoned(picked.epochMs, zone).toString({
      smallestUnit: 'millisecond',
      timeZoneName: 'never',
    }),
    zone,
    source: picked.source,
    confidence: implausible ? 'low' : picked.confidence,
    cameraKey,
    implausible,
    notes: [...ctx.notes, ...plausibility],
  };
}
