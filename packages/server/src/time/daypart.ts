import { getTimes } from 'suncalc';
import { Temporal } from 'temporal-polyfill';
import type { DayPart, IsoUtc, ProjectSettings } from '@dit/shared';
import { dayFor } from './day.js';
import { isoUtcToMs } from './parse.js';
import { zoneAt } from './zones.js';

export interface GeoPoint {
  lat: number;
  lon: number;
}

type DayPartProject = Pick<
  ProjectSettings,
  'zones' | 'startDate' | 'endDate' | 'dayCutoff' | 'dayNightSplit'
>;

/**
 * Optional day/evening split (off by default): "evening" starts at sunset of the lived day plus
 * `dayNightSplit.eveningOffsetMinutes` (default 60). Coordinates come from GPS or the project city.
 * Returns null when the split is disabled. Polar day/night (no sunset) counts as "day".
 */
export function classifyDayPart(
  utc: IsoUtc | string,
  where: GeoPoint,
  project: DayPartProject,
): DayPart | null {
  if (!project.dayNightSplit.enabled) return null;
  const epochMs = isoUtcToMs(utc);
  const lived = Temporal.PlainDate.from(dayFor(utc, project).isoDate);
  const zone = zoneAt(epochMs, project);
  const noon = lived.toZonedDateTime({ timeZone: zone, plainTime: '12:00' });
  const { sunset } = getTimes(new Date(noon.epochMilliseconds), where.lat, where.lon);
  if (sunset === null || Number.isNaN(sunset.getTime())) return 'day';
  const eveningStart = sunset.getTime() + project.dayNightSplit.eveningOffsetMinutes * 60_000;
  return epochMs >= eveningStart ? 'evening' : 'day';
}
