import { Temporal } from 'temporal-polyfill';
import type { IsoUtc } from '@dit/shared';

/** A date-time as written in metadata: a wall-clock plus an optional explicit offset. */
export interface ParsedDateTime {
  wall: Temporal.PlainDateTime;
  /** Explicit offset in minutes (`Z` = 0), null when the value carries no zone. */
  offsetMinutes: number | null;
}

// ExifTool style `2026:08:08 10:19:17[.123][+01:00|Z]` and ISO style `2026-08-08T10:19:17[.123][-06:00|Z]`.
const DATE_TIME_RE =
  /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;
const OFFSET_RE = /^([+-])(\d{2}):?(\d{2})$/;

/** Parses `+02:00`, `-0800`, `Z`. Returns minutes east of UTC, or null when absent/invalid. */
export function parseOffset(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const s = raw.trim();
  if (s === '') return null;
  if (s.toUpperCase() === 'Z') return 0;
  const m = OFFSET_RE.exec(s);
  if (m === null) return null;
  const hours = Number(m[2]);
  const minutes = Number(m[3]);
  if (hours > 18 || minutes > 59) return null;
  const total = hours * 60 + minutes;
  return m[1] === '-' ? -total : total;
}

/**
 * Parses a raw metadata date string without any time zone inference. All-zero or out-of-range dates
 * (`0000:00:00 00:00:00`, month 13…) return null.
 */
export function parseMetaDateTime(raw: string | null | undefined): ParsedDateTime | null {
  if (raw === null || raw === undefined) return null;
  const m = DATE_TIME_RE.exec(raw.trim());
  if (m === null) return null;
  const [, y, mo, d, h, mi, s, frac, off] = m;
  const year = Number(y);
  if (year === 0) return null;
  const fraction = (frac ?? '').padEnd(9, '0').slice(0, 9);
  let wall: Temporal.PlainDateTime;
  try {
    wall = Temporal.PlainDateTime.from(
      {
        year,
        month: Number(mo),
        day: Number(d),
        hour: Number(h),
        minute: Number(mi),
        second: Number(s ?? '0'),
        millisecond: Number(fraction.slice(0, 3)),
        microsecond: Number(fraction.slice(3, 6)),
        nanosecond: Number(fraction.slice(6, 9)),
      },
      { overflow: 'reject' },
    );
  } catch {
    return null;
  }
  let offsetMinutes: number | null = null;
  if (off !== undefined) {
    offsetMinutes = parseOffset(off);
    if (offsetMinutes === null) return null;
  }
  return { wall, offsetMinutes };
}

/** `SubSecTimeOriginal` digits → milliseconds ("05" = 50 ms, "123456" = 123 ms). Null when absent/invalid. */
export function parseSubSecMs(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const s = raw.trim();
  if (!/^\d{1,9}$/.test(s)) return null;
  return Number(s.padEnd(3, '0').slice(0, 3));
}

/** Epoch ms of a wall-clock read as if it were UTC. */
export function wallAsUtcMs(wall: Temporal.PlainDateTime): number {
  return wall.toZonedDateTime('UTC').epochMilliseconds;
}

/** Real instant of a wall-clock shown by a clock running at a fixed UTC offset. */
export function wallMinusOffsetMs(wall: Temporal.PlainDateTime, offsetMinutes: number): number {
  return wallAsUtcMs(wall) - offsetMinutes * 60_000;
}

export function toIsoUtc(epochMs: number): IsoUtc {
  return Temporal.Instant.fromEpochMilliseconds(epochMs).toString({
    smallestUnit: 'millisecond',
  }) as IsoUtc;
}

export function isoUtcToMs(utc: IsoUtc | string): number {
  return Temporal.Instant.from(utc).epochMilliseconds;
}

/** Parses an `HH:MM` cutoff into minutes after midnight. */
export function parseClockMinutes(hhmm: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (m === null) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}
