import { DitError } from '../errors/index.js';

/** Fixed English month names, independent of the system locale. */
export const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export interface CalendarDate {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;

/** Parses a calendar date `YYYY-MM-DD` (no time zone involved); INVALID_INPUT when malformed or impossible. */
export function parseIsoDate(s: string): CalendarDate {
  const m = ISO_DATE.exec(s);
  if (m === null)
    throw new DitError('INVALID_INPUT', `Invalid date "${s}" (expected YYYY-MM-DD)`, { value: s });
  const date = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  const probe = new Date(Date.UTC(date.year, date.month - 1, date.day));
  if (
    probe.getUTCFullYear() !== date.year ||
    probe.getUTCMonth() !== date.month - 1 ||
    probe.getUTCDate() !== date.day
  ) {
    throw new DitError('INVALID_INPUT', `Invalid date "${s}"`, { value: s });
  }
  return date;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** `2026-11-02` → `02.11.2026` (European date used in folder names). */
export function formatEuDate(isoDate: string): string {
  const d = parseIsoDate(isoDate);
  return `${pad2(d.day)}.${pad2(d.month)}.${String(d.year)}`;
}

/** `2026-11-02` → `November 2026`. */
export function monthYearLabel(isoDate: string): string {
  const d = parseIsoDate(isoDate);
  return `${MONTH_NAMES[d.month - 1] ?? ''} ${String(d.year)}`;
}

/**
 * Label covering a date range: `November 2026`, `October–November 2026`,
 * or `December 2026–January 2027` (en dash). Offered as the editable label for multi-month trips.
 */
export function rangeMonthLabel(startDate: string, endDate: string): string {
  const a = parseIsoDate(startDate);
  const b = parseIsoDate(endDate);
  const monthA = MONTH_NAMES[a.month - 1] ?? '';
  const monthB = MONTH_NAMES[b.month - 1] ?? '';
  if (a.year === b.year && a.month === b.month) return `${monthA} ${String(a.year)}`;
  if (a.year === b.year) return `${monthA}–${monthB} ${String(a.year)}`;
  return `${monthA} ${String(a.year)}–${monthB} ${String(b.year)}`;
}

/** The `{Month YYYY}` value: the user's label when set, otherwise the start month (two-month rule). */
export function projectMonthLabel(settings: {
  monthLabel: string | null;
  startDate: string;
}): string {
  const custom = settings.monthLabel?.trim() ?? '';
  return custom !== '' ? custom : monthYearLabel(settings.startDate);
}

function epochDay(d: CalendarDate): number {
  return Date.UTC(d.year, d.month - 1, d.day) / 86_400_000;
}

/**
 * Day number of `dayDate` (already cutoff-adjusted, in the project zone) relative to the project
 * start: start date = 1. Dates before the start are Day 00 (decision D5).
 */
export function dayNumber(startDate: string, dayDate: string): number {
  const n = epochDay(parseIsoDate(dayDate)) - epochDay(parseIsoDate(startDate)) + 1;
  return n < 1 ? 0 : n;
}

/** Two-digit (at least) day label: 0 → `00`, 3 → `03`, 120 → `120`. */
export function formatDayNumber(n: number): string {
  return pad2(n);
}
