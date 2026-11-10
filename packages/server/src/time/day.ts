import { Temporal } from 'temporal-polyfill';
import type { DayAssignment, IsoUtc, ProjectSettings } from '@dit/shared';
import { DitError } from '../errors/index.js';
import { isoUtcToMs, parseClockMinutes } from './parse.js';
import { toZoned, zoneAt } from './zones.js';

type DayProject = Pick<ProjectSettings, 'zones' | 'startDate' | 'endDate' | 'dayCutoff'>;

function plainDate(value: string, field: string): Temporal.PlainDate {
  try {
    return Temporal.PlainDate.from(value, { overflow: 'reject' });
  } catch (err) {
    throw new DitError(
      'INVALID_INPUT',
      `Invalid project ${field}: ${value}`,
      { field, value },
      { cause: err },
    );
  }
}

export function formatEuropeanDate(d: Temporal.PlainDate): string {
  return `${String(d.day).padStart(2, '0')}.${String(d.month).padStart(2, '0')}.${String(d.year).padStart(4, '0')}`;
}

/**
 * The lived project day of a capture instant: UTC → project zone (segment active at that instant), minus the
 * day cutoff on the wall clock (a 01:30 shot with cutoff 04:00 belongs to the previous day). Day numbering is
 * fixed by the project start date (Day 01 = start); earlier footage gets `Day 00 - <its date>` (D5).
 */
export function dayFor(utc: IsoUtc | string, project: DayProject): DayAssignment {
  const cutoff = parseClockMinutes(project.dayCutoff);
  if (cutoff === null) {
    throw new DitError('INVALID_INPUT', `Invalid day cutoff: ${project.dayCutoff}`, {
      dayCutoff: project.dayCutoff,
    });
  }
  const start = plainDate(project.startDate, 'startDate');
  const end = project.endDate === null ? null : plainDate(project.endDate, 'endDate');
  const epochMs = isoUtcToMs(utc);
  const local = toZoned(epochMs, zoneAt(epochMs, project)).toPlainDateTime();
  const lived = local.subtract({ minutes: cutoff }).toPlainDate();

  const preStart = Temporal.PlainDate.compare(lived, start) < 0;
  const dayIndex = preStart ? 0 : start.until(lived, { largestUnit: 'days' }).days + 1;
  const dayDate = formatEuropeanDate(lived);
  return {
    dayIndex,
    isoDate: lived.toString(),
    dayDate,
    label: `Day ${String(dayIndex).padStart(2, '0')} - ${dayDate}`,
    preStart,
    afterEnd: end !== null && Temporal.PlainDate.compare(lived, end) > 0,
  };
}
