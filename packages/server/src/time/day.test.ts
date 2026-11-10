import { describe, expect, it } from 'vitest';
import type { ProjectId, ProjectSettings } from '@dit/shared';
import { isDitError } from '../errors/index.js';
import { dayFor } from './day.js';
import { classifyDayPart } from './daypart.js';
import { zoneAt } from './zones.js';

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
  } catch (e) {
    return isDitError(e) ? e.code : 'not-a-DitError';
  }
  return null;
}

function project(overrides: Partial<ProjectSettings> = {}): ProjectSettings {
  return {
    projectId: '00000000-0000-4000-8000-000000000001' as ProjectId,
    template: 'trip',
    name: 'San Francisco',
    monthLabel: null,
    startDate: '2026-10-30',
    endDate: '2026-11-08',
    zones: [{ zone: 'America/Los_Angeles', fromUtc: null }],
    cameraClocks: [],
    dayCutoff: '04:00',
    renameFiles: true,
    dayNightSplit: { enabled: false, eveningOffsetMinutes: 60 },
    requiredCopies: 2,
    ...overrides,
  };
}

describe('dayFor', () => {
  const p = project();

  it('Day 01 is the start date', () => {
    expect(dayFor('2026-10-30T19:00:00.000Z', p)).toEqual({
      dayIndex: 1,
      isoDate: '2026-10-30',
      dayDate: '30.10.2026',
      label: 'Day 01 - 30.10.2026',
      preStart: false,
      afterEnd: false,
    });
  });

  it('applies the 04:00 cutoff on the local wall clock (03:59:59 → previous day, 04:00 → same day)', () => {
    // 2026-11-03 03:59:59 PST = 11:59:59Z
    expect(dayFor('2026-11-03T11:59:59.000Z', p).label).toBe('Day 04 - 02.11.2026');
    expect(dayFor('2026-11-03T12:00:00.000Z', p).label).toBe('Day 05 - 03.11.2026');
  });

  it('01:30 at night stays in the lived (previous) day', () => {
    expect(dayFor('2026-11-03T09:30:00.000Z', p).label).toBe('Day 04 - 02.11.2026'); // 01:30 PST
  });

  it('pre-start footage → Day 00 per date (D5)', () => {
    const a = dayFor('2026-10-29T22:00:00.000Z', p); // 15:00 PDT on 29.10
    expect(a).toMatchObject({ dayIndex: 0, label: 'Day 00 - 29.10.2026', preStart: true });
    expect(dayFor('2026-10-28T22:00:00.000Z', p).label).toBe('Day 00 - 28.10.2026');
  });

  it('numbering is fixed by the start date, not by the first file', () => {
    expect(dayFor('2026-11-05T20:00:00.000Z', p).dayIndex).toBe(7);
  });

  it('after the end date: afterEnd (normal Inbox)', () => {
    expect(dayFor('2026-11-09T20:00:00.000Z', p)).toMatchObject({ dayIndex: 11, afterEnd: true });
    expect(dayFor('2026-11-09T20:00:00.000Z', project({ endDate: null })).afterEnd).toBe(false);
  });

  it('is independent of the laptop time zone (pure UTC → IANA)', () => {
    const before = process.env.TZ;
    process.env.TZ = 'Asia/Tokyo';
    try {
      expect(dayFor('2026-11-03T09:30:00.000Z', p).label).toBe('Day 04 - 02.11.2026');
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it('rejects invalid cutoffs and dates with INVALID_INPUT', () => {
    expect(codeOf(() => dayFor('2026-11-03T09:30:00.000Z', project({ dayCutoff: '4:00' })))).toBe(
      'INVALID_INPUT',
    );
    expect(
      codeOf(() => dayFor('2026-11-03T09:30:00.000Z', project({ startDate: '2026-02-30' }))),
    ).toBe('INVALID_INPUT');
  });
});

describe('zone segments', () => {
  const multi = project({
    zones: [
      {
        zone: 'America/New_York',
        fromUtc: '2026-11-05T08:00:00.000Z' as ProjectSettings['zones'][number]['fromUtc'],
      },
      { zone: 'America/Los_Angeles', fromUtc: null },
    ],
  });

  it('picks the segment active at the instant (order of the list does not matter)', () => {
    expect(zoneAt(Date.parse('2026-11-04T15:00:00Z'), multi)).toBe('America/Los_Angeles');
    expect(zoneAt(Date.parse('2026-11-06T15:00:00Z'), multi)).toBe('America/New_York');
    // 2026-11-06 10:00 EST → lived day 06.11 = Day 08
    expect(dayFor('2026-11-06T15:00:00.000Z', multi).label).toBe('Day 08 - 06.11.2026');
  });

  it('rejects an empty or unknown zone list', () => {
    expect(codeOf(() => zoneAt(0, { zones: [] }))).toBe('INVALID_INPUT');
    expect(codeOf(() => zoneAt(0, { zones: [{ zone: 'Mars/Olympus', fromUtc: null }] }))).toBe(
      'INVALID_INPUT',
    );
  });
});

describe('classifyDayPart (sunrise/sunset, optional)', () => {
  const sf = { lat: 37.7749, lon: -122.4194 };
  const enabled = project({ dayNightSplit: { enabled: true, eveningOffsetMinutes: 60 } });

  it('is off by default', () => {
    expect(classifyDayPart('2026-11-03T02:30:00.000Z', sf, project())).toBeNull();
  });

  it('evening starts 60 min after sunset (SF sunset ≈ 17:00 PST on 02.11.2026)', () => {
    expect(classifyDayPart('2026-11-02T20:00:00.000Z', sf, enabled)).toBe('day'); // 12:00
    expect(classifyDayPart('2026-11-03T01:30:00.000Z', sf, enabled)).toBe('day'); // 17:30
    expect(classifyDayPart('2026-11-03T02:30:00.000Z', sf, enabled)).toBe('evening'); // 18:30
    expect(classifyDayPart('2026-11-03T09:30:00.000Z', sf, enabled)).toBe('evening'); // 01:30, lived 02.11
  });

  it('the threshold is configurable', () => {
    const late = project({ dayNightSplit: { enabled: true, eveningOffsetMinutes: 120 } });
    expect(classifyDayPart('2026-11-03T02:30:00.000Z', sf, late)).toBe('day');
  });

  it('polar night (no sunset) counts as day', () => {
    const svalbard = project({
      zones: [{ zone: 'Arctic/Longyearbyen', fromUtc: null }],
      startDate: '2026-12-20',
      endDate: null,
      dayNightSplit: { enabled: true, eveningOffsetMinutes: 60 },
    });
    expect(classifyDayPart('2026-12-21T20:00:00.000Z', { lat: 78.22, lon: 15.65 }, svalbard)).toBe(
      'day',
    );
  });
});
