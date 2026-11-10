import { Temporal } from 'temporal-polyfill';
import type { ProjectSettings, TimeNote } from '@dit/shared';
import { toZoned, zoneAt } from './zones.js';

export const DEFAULT_IMPLAUSIBLE_MARGIN_DAYS = 30;
/** Without an end date the project window is assumed to last at most this long. */
const OPEN_PROJECT_MAX_DAYS = 366;
const EARLIEST_PLAUSIBLE_YEAR = 2005;

type WindowProject = Pick<ProjectSettings, 'zones' | 'startDate' | 'endDate'>;

/**
 * Flags dates that are almost certainly wrong (spec: "Ceas resetat după scoaterea bateriei"):
 * before 2005, far outside the project window (± margin), and camera reset defaults (1 January, 00:xx)
 * outside the window. A real 1 January shot inside the project stays plausible.
 */
export function checkPlausibility(
  epochMs: number,
  wall: Temporal.PlainDateTime | null,
  project: WindowProject,
  marginDays: number = DEFAULT_IMPLAUSIBLE_MARGIN_DAYS,
): TimeNote[] {
  const notes: TimeNote[] = [];
  const local = toZoned(epochMs, zoneAt(epochMs, project)).toPlainDate();
  if (
    local.year < EARLIEST_PLAUSIBLE_YEAR ||
    (wall !== null && wall.year < EARLIEST_PLAUSIBLE_YEAR)
  ) {
    notes.push({ code: 'implausible-before-2005', detail: local.toString() });
  }

  const start = Temporal.PlainDate.from(project.startDate);
  const end =
    project.endDate === null
      ? start.add({ days: OPEN_PROJECT_MAX_DAYS })
      : Temporal.PlainDate.from(project.endDate);
  const outside =
    Temporal.PlainDate.compare(local, start.subtract({ days: marginDays })) < 0 ||
    Temporal.PlainDate.compare(local, end.add({ days: marginDays })) > 0;
  if (outside) {
    notes.push({
      code: 'implausible-outside-project',
      detail: `${local.toString()} vs ${start.toString()}..${end.toString()}`,
    });
    if (wall !== null && wall.month === 1 && wall.day === 1 && wall.hour === 0) {
      notes.push({ code: 'implausible-camera-default', detail: wall.toString() });
    }
  }
  return notes;
}
