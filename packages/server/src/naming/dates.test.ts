import { describe, expect, it } from 'vitest';
import { isDitError } from '../errors/index.js';
import {
  MONTH_NAMES,
  dayNumber,
  formatDayNumber,
  formatEuDate,
  monthYearLabel,
  parseIsoDate,
  projectMonthLabel,
  rangeMonthLabel,
} from './index.js';

describe('dates and month labels', () => {
  it('uses fixed English month names', () => {
    expect(MONTH_NAMES).toHaveLength(12);
    expect(monthYearLabel('2026-11-02')).toBe('November 2026');
    expect(monthYearLabel('2027-01-31')).toBe('January 2027');
  });

  it('is independent of the process locale', () => {
    const prev = process.env.LANG;
    process.env.LANG = 'ro_RO.UTF-8';
    try {
      expect(monthYearLabel('2026-11-02')).toBe('November 2026');
    } finally {
      if (prev === undefined) delete process.env.LANG;
      else process.env.LANG = prev;
    }
  });

  it('formats European dates', () => {
    expect(formatEuDate('2026-11-02')).toBe('02.11.2026');
  });

  it('rejects malformed and impossible dates', () => {
    for (const bad of ['2026-02-30', '2026-13-01', '26-11-02', '2026-11-02T00:00']) {
      expect(() => parseIsoDate(bad)).toThrow();
      try {
        parseIsoDate(bad);
      } catch (e) {
        expect(isDitError(e, 'INVALID_INPUT')).toBe(true);
      }
    }
  });

  it('two-month rule: default is the start month, a range label is offered', () => {
    expect(projectMonthLabel({ monthLabel: null, startDate: '2026-10-28' })).toBe('October 2026');
    expect(rangeMonthLabel('2026-10-28', '2026-11-05')).toBe('October–November 2026');
    expect(rangeMonthLabel('2026-12-28', '2027-01-03')).toBe('December 2026–January 2027');
    expect(rangeMonthLabel('2026-11-01', '2026-11-20')).toBe('November 2026');
  });

  it('uses the edited label when set (blank falls back)', () => {
    expect(
      projectMonthLabel({ monthLabel: 'October–November 2026', startDate: '2026-10-28' }),
    ).toBe('October–November 2026');
    expect(projectMonthLabel({ monthLabel: '  ', startDate: '2026-10-28' })).toBe('October 2026');
  });

  it('numbers days from the project start; earlier dates are Day 00', () => {
    expect(dayNumber('2026-11-02', '2026-11-02')).toBe(1);
    expect(dayNumber('2026-11-02', '2026-11-04')).toBe(3);
    expect(dayNumber('2026-10-28', '2026-11-05')).toBe(9);
    expect(dayNumber('2026-11-02', '2026-11-01')).toBe(0);
    expect(dayNumber('2026-11-02', '2026-10-01')).toBe(0);
    expect(formatDayNumber(0)).toBe('00');
    expect(formatDayNumber(7)).toBe('07');
    expect(formatDayNumber(123)).toBe('123');
  });

  it('counts calendar days across DST changes', () => {
    expect(dayNumber('2026-10-24', '2026-10-26')).toBe(3);
    expect(dayNumber('2026-10-31', '2026-11-02')).toBe(3);
  });
});
