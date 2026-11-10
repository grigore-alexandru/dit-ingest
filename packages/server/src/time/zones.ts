import { Temporal } from 'temporal-polyfill';
import type { ProjectSettings, ZoneSegment } from '@dit/shared';
import { DitError } from '../errors/index.js';

function segmentStartMs(seg: ZoneSegment): number {
  return seg.fromUtc === null
    ? Number.NEGATIVE_INFINITY
    : Temporal.Instant.from(seg.fromUtc).epochMilliseconds;
}

/** Throws INVALID_INPUT when the project has no zone or an unknown IANA zone. */
export function validateZones(zones: readonly ZoneSegment[]): void {
  if (zones.length === 0) throw new DitError('INVALID_INPUT', 'Project has no time zone', {});
  for (const seg of zones) {
    try {
      Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(seg.zone);
      if (seg.fromUtc !== null) Temporal.Instant.from(seg.fromUtc);
    } catch (err) {
      throw new DitError(
        'INVALID_INPUT',
        `Invalid project zone segment ${seg.zone}`,
        { segment: seg },
        { cause: err },
      );
    }
  }
}

/** The IANA zone of the project segment active at `epochMs` (segments start at `fromUtc`; null = from start). */
export function zoneAt(epochMs: number, project: Pick<ProjectSettings, 'zones'>): string {
  validateZones(project.zones);
  const sorted = [...project.zones].sort((a, b) => segmentStartMs(a) - segmentStartMs(b));
  let zone = sorted[0]?.zone ?? 'UTC';
  for (const seg of sorted) {
    if (segmentStartMs(seg) <= epochMs) zone = seg.zone;
  }
  return zone;
}

export function toZoned(epochMs: number, zone: string): Temporal.ZonedDateTime {
  return Temporal.Instant.fromEpochMilliseconds(epochMs).toZonedDateTimeISO(zone);
}

/**
 * Interprets a zoneless wall-clock in the project zone (used only when no camera clock is known).
 * `ambiguous` is true when the wall-clock falls in a DST fold or gap; Temporal's 'compatible' rule is applied.
 */
export function wallInProjectZone(
  wall: Temporal.PlainDateTime,
  project: Pick<ProjectSettings, 'zones'>,
): { epochMs: number; zone: string; ambiguous: boolean } {
  // The segment depends on the instant: start from the wall read as UTC, then settle on the segment found.
  let zone = zoneAt(wall.toZonedDateTime('UTC').epochMilliseconds, project);
  let epochMs = wall.toZonedDateTime(zone, { disambiguation: 'compatible' }).epochMilliseconds;
  const settled = zoneAt(epochMs, project);
  if (settled !== zone) {
    zone = settled;
    epochMs = wall.toZonedDateTime(zone, { disambiguation: 'compatible' }).epochMilliseconds;
  }
  let ambiguous = false;
  try {
    wall.toZonedDateTime(zone, { disambiguation: 'reject' });
  } catch {
    ambiguous = true;
  }
  return { epochMs, zone, ambiguous };
}
