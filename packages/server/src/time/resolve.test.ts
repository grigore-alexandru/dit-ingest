import { describe, expect, it } from 'vitest';
import type {
  CameraClock,
  ProjectId,
  ProjectSettings,
  TimeNoteCode,
  TimeResult,
} from '@dit/shared';
import { dayFor } from './day.js';
import { profileFor, TIME_PROFILES } from './profiles.js';
import { resolveCaptureTime, type CaptureMeta } from './resolve.js';

/** San Francisco trip: project zone America/Los_Angeles, Day 01 = 30.10.2026, US DST ends 01.11.2026. */
function sfProject(overrides: Partial<ProjectSettings> = {}): ProjectSettings {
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

function meta(overrides: Partial<CaptureMeta> = {}): CaptureMeta {
  return {
    make: 'SONY',
    model: 'ILCE-7M4',
    bodySerial: '1234567',
    isVideo: false,
    dateTimeOriginal: null,
    offsetTimeOriginal: null,
    subSecTimeOriginal: null,
    gpsDateTime: null,
    quickTimeCreateDate: null,
    quickTimeMediaCreateDate: null,
    keysCreationDate: null,
    xmlCreationDate: null,
    sidecarCreationDate: null,
    durationSec: null,
    fileMtimeMs: null,
    ...overrides,
  };
}

const KEY = 'SONY|ILCE-7M4|1234567';
function clock(offsetMinutes: number, source: CameraClock['source'] = 'user'): CameraClock {
  return { cameraKey: KEY, offsetMinutes, source };
}

const sony = TIME_PROFILES.sony;
const codes = (r: TimeResult): TimeNoteCode[] => r.notes.map((n) => n.code);

describe('San Francisco scenario: camera on Romanian time, project America/Los_Angeles', () => {
  const project = sfProject();

  it('camera clock +02:00 (EU winter time after 25.10.2026): UTC = wall − 2h, day in LA', () => {
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '2026:11:02 00:30:12' }),
      sony,
      clock(120),
      project,
    );
    expect(r.utc).toBe('2026-11-01T22:30:12.000Z');
    expect(r.local).toBe('2026-11-01T14:30:12.000-08:00');
    expect(r.zone).toBe('America/Los_Angeles');
    expect(r.source).toBe('exif-camera-offset');
    expect(r.confidence).toBe('medium');
    expect(r.cameraKey).toBe(KEY);
    expect(r.implausible).toBe(false);
    expect(dayFor(r.utc ?? '', project).label).toBe('Day 03 - 01.11.2026');
  });

  it('camera left on summer time +03:00: UTC = wall − 3h', () => {
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '2026:11:02 00:30:12' }),
      sony,
      clock(180),
      project,
    );
    expect(r.utc).toBe('2026-11-01T21:30:12.000Z');
    expect(r.local).toBe('2026-11-01T13:30:12.000-08:00');
  });

  it('US DST change 01.11.2026: the fixed camera offset stays fixed, IANA handles PDT → PST', () => {
    const before = resolveCaptureTime(
      meta({ dateTimeOriginal: '2026:11:01 10:30:00' }),
      sony,
      clock(120),
      project,
    );
    const after = resolveCaptureTime(
      meta({ dateTimeOriginal: '2026:11:01 11:30:00' }),
      sony,
      clock(120),
      project,
    );
    expect(before.utc).toBe('2026-11-01T08:30:00.000Z');
    expect(before.local).toBe('2026-11-01T01:30:00.000-07:00');
    expect(after.utc).toBe('2026-11-01T09:30:00.000Z');
    expect(after.local).toBe('2026-11-01T01:30:00.000-08:00');
    // Both 01:30 shots are before the 04:00 cutoff: they stay in the lived day 31.10.
    expect(dayFor(before.utc ?? '', project).label).toBe('Day 02 - 31.10.2026');
    expect(dayFor(after.utc ?? '', project).label).toBe('Day 02 - 31.10.2026');
  });

  it('OffsetTimeOriginal present and no declared clock: exif-offset, high confidence', () => {
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '2026:11:02 00:30:12', offsetTimeOriginal: '+02:00' }),
      sony,
      null,
      project,
    );
    expect(r.utc).toBe('2026-11-01T22:30:12.000Z');
    expect(r.source).toBe('exif-offset');
    expect(r.confidence).toBe('high');
  });

  it('OffsetTimeOriginal reflects a wrong zone menu (+01:00): a declared camera clock wins and is noted', () => {
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '2026:11:02 00:30:12', offsetTimeOriginal: '+01:00' }),
      sony,
      clock(120),
      project,
    );
    expect(r.utc).toBe('2026-11-01T22:30:12.000Z');
    expect(r.source).toBe('exif-camera-offset');
    expect(codes(r)).toContain('embedded-offset-overridden');
  });

  it('a default (unconfirmed) camera clock does not override the embedded offset', () => {
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '2026:11:02 00:30:12', offsetTimeOriginal: '+01:00' }),
      sony,
      clock(120, 'default'),
      project,
    );
    expect(r.utc).toBe('2026-11-01T23:30:12.000Z');
    expect(r.source).toBe('exif-offset');
  });

  it('calibrated clocks give high confidence, default clocks low', () => {
    const m = meta({ dateTimeOriginal: '2026:11:02 00:30:12' });
    expect(resolveCaptureTime(m, sony, clock(120, 'gps-calibration'), project).confidence).toBe(
      'high',
    );
    expect(resolveCaptureTime(m, sony, clock(120, 'reference-photo'), project).confidence).toBe(
      'high',
    );
    expect(resolveCaptureTime(m, sony, clock(120, 'default'), project).confidence).toBe('low');
  });

  it('no camera clock and no offset: wall-clock read in the project zone, low confidence', () => {
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '2026:11:02 14:30:12' }),
      sony,
      null,
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
    expect(r.confidence).toBe('low');
    expect(codes(r)).toContain('assumed-project-zone');
  });

  it('wall-clock in the DST fold without a camera clock is flagged dst-ambiguous', () => {
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '2026:11:01 01:30:00' }),
      sony,
      null,
      project,
    );
    expect(r.utc).toBe('2026-11-01T08:30:00.000Z'); // 'compatible' picks the earlier (PDT) instant
    expect(codes(r)).toContain('dst-ambiguous');
  });

  it('SubSecTimeOriginal keeps burst ordering', () => {
    const r = resolveCaptureTime(
      meta({
        dateTimeOriginal: '2026:11:02 00:30:12',
        offsetTimeOriginal: '+02:00',
        subSecTimeOriginal: '05',
      }),
      sony,
      null,
      project,
    );
    expect(r.utc).toBe('2026-11-01T22:30:12.050Z');
  });
});

describe('GPS time', () => {
  const project = sfProject();

  it('GPSDateTime wins over the camera clock and disagreement with the declared clock is noted', () => {
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '2026:11:03 00:30:12', gpsDateTime: '2026:11:02 22:30:12Z' }),
      sony,
      clock(180),
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
    expect(r.source).toBe('gps');
    expect(r.confidence).toBe('high');
    expect(codes(r)).toContain('clock-offset-disagrees-with-gps');
  });

  it('GPS time stays correct even when the camera clock was reset (not implausible)', () => {
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '2000:01:01 00:00:05', gpsDateTime: '2026:11:02 22:30:12Z' }),
      sony,
      null,
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
    expect(r.implausible).toBe(false);
  });

  it('a zoneless GPSDateTime is still UTC', () => {
    const r = resolveCaptureTime(meta({ gpsDateTime: '2026:11:02 22:30:12' }), sony, null, project);
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
  });
});

describe('video CreateDate per maker profile', () => {
  const project = sfProject();

  it('double-correction guard: camera-UTC CreateDate is NOT shifted by the camera clock offset', () => {
    const r = resolveCaptureTime(
      meta({ isVideo: true, quickTimeCreateDate: '2026:11:02 22:30:12' }),
      sony,
      clock(120),
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z'); // not 20:30:12
    expect(r.source).toBe('video-utc');
    expect(r.confidence).toBe('medium');
    expect(codes(r)).toContain('camera-utc-not-shifted');
  });

  it('camera-UTC with a wrong camera zone (+01:00 in the sidecar) is corrected to the declared clock once', () => {
    // Clock shows Romanian time 00:30:12 (+02:00); the camera believed +01:00 and wrote CreateDate = 23:30:12.
    const r = resolveCaptureTime(
      meta({
        isVideo: true,
        quickTimeCreateDate: '2026:11:02 23:30:12',
        sidecarCreationDate: '2026:11:03 00:30:12+01:00',
      }),
      sony,
      clock(120),
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
    expect(codes(r)).toContain('camera-zone-corrected');
  });

  it('camera-UTC with a matching sidecar zone: high confidence, no shift', () => {
    const r = resolveCaptureTime(
      meta({
        isVideo: true,
        quickTimeCreateDate: '2026:11:02 22:30:12',
        sidecarCreationDate: '2026:11:03 00:30:12+02:00',
      }),
      sony,
      clock(120),
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
    expect(r.confidence).toBe('high');
  });

  it('embedded Sony XML CreationDate (wall + offset) is preferred to CreateDate', () => {
    const r = resolveCaptureTime(
      meta({
        isVideo: true,
        quickTimeCreateDate: '2026:11:02 23:30:12',
        xmlCreationDate: '2026:11:03 00:30:12+01:00',
      }),
      sony,
      clock(120),
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
    expect(r.source).toBe('video-local');
    expect(codes(r)).toContain('embedded-offset-overridden');
  });

  it('iPhone Keys:CreationDate is used with its offset', () => {
    const r = resolveCaptureTime(
      meta({
        make: 'Apple',
        model: 'iPhone 15 Pro',
        bodySerial: null,
        isVideo: true,
        keysCreationDate: '2026:11:02 14:30:12-08:00',
        quickTimeCreateDate: '2026:11:02 22:30:13',
      }),
      TIME_PROFILES.apple,
      null,
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
    expect(r.source).toBe('video-local');
    expect(r.confidence).toBe('high');
    expect(r.cameraKey).toBe('APPLE|IPHONE 15 PRO|');
  });

  it('Android CreateDate is true UTC at the END of recording: duration is subtracted', () => {
    const r = resolveCaptureTime(
      meta({
        make: 'samsung',
        model: 'SM-S918B',
        isVideo: true,
        quickTimeCreateDate: '2026:11:02 22:35:12',
        durationSec: 300,
      }),
      profileFor({ make: 'samsung', model: 'SM-S918B' }),
      null,
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
    expect(codes(r)).toContain('end-time-adjusted');
  });

  it('GoPro wall-clock CreateDate gets the camera clock offset', () => {
    const r = resolveCaptureTime(
      meta({
        make: 'GoPro',
        model: 'HERO11 Black',
        isVideo: true,
        quickTimeCreateDate: '2026:11:02 14:30:12',
      }),
      TIME_PROFILES.gopro,
      { cameraKey: 'GOPRO|HERO11 BLACK|', offsetMinutes: -480, source: 'user' },
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
    expect(r.source).toBe('video-local');
  });

  it('clip 23:50 → 00:20 belongs to the day it started (DJI: wall-clock CreateDate at the end)', () => {
    const midnight = sfProject({ dayCutoff: '00:00' });
    const r = resolveCaptureTime(
      meta({
        make: 'DJI',
        model: 'FC3582',
        isVideo: true,
        quickTimeCreateDate: '2026:11:03 00:20:00',
        durationSec: 1800,
      }),
      profileFor({ make: 'DJI', model: 'FC3582' }),
      { cameraKey: 'DJI|FC3582|', offsetMinutes: -480, source: 'user' },
      midnight,
    );
    expect(r.local).toBe('2026-11-02T23:50:00.000-08:00');
    expect(dayFor(r.utc ?? '', midnight).label).toBe('Day 04 - 02.11.2026');
  });

  it('clip 03:50 → 04:20 starts before the 04:00 cutoff: previous lived day', () => {
    const r = resolveCaptureTime(
      meta({
        make: 'DJI',
        model: 'FC3582',
        isVideo: true,
        quickTimeCreateDate: '2026:11:03 04:20:00',
        durationSec: 1800,
      }),
      profileFor({ make: 'DJI', model: 'FC3582' }),
      { cameraKey: 'DJI|FC3582|', offsetMinutes: -480, source: 'user' },
      project,
    );
    expect(dayFor(r.utc ?? '', project).label).toBe('Day 04 - 02.11.2026');
  });

  it('ambiguous maker: the reading closest to (mtime − duration) is chosen and flagged', () => {
    const r = resolveCaptureTime(
      meta({
        make: 'Acme',
        model: 'Cam',
        bodySerial: null,
        isVideo: true,
        quickTimeCreateDate: '2026:11:02 14:30:12',
        durationSec: 60,
        fileMtimeMs: Date.parse('2026-11-02T22:31:12Z'),
      }),
      profileFor({ make: 'Acme', model: 'Cam' }),
      null,
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
    expect(r.source).toBe('video-local');
    expect(r.confidence).toBe('low');
    expect(codes(r)).toContain('ambiguous-video-time');
    expect(codes(r)).not.toContain('ambiguous-video-day');
  });

  it('ambiguous readings on different project days are flagged for review', () => {
    const r = resolveCaptureTime(
      meta({
        make: 'Acme',
        model: 'Cam',
        isVideo: true,
        quickTimeCreateDate: '2026:11:03 10:00:00',
      }),
      TIME_PROFILES.unknown,
      null,
      project,
    );
    expect(r.utc).toBe('2026-11-03T10:00:00.000Z'); // standard (UTC) reading without mtime
    expect(codes(r)).toContain('ambiguous-video-day');
  });

  it('all-zero CreateDate falls through to MediaCreateDate', () => {
    const r = resolveCaptureTime(
      meta({
        isVideo: true,
        quickTimeCreateDate: '0000:00:00 00:00:00',
        quickTimeMediaCreateDate: '2026:11:02 22:30:12',
      }),
      sony,
      null,
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
    expect(codes(r)).toContain('invalid-date');
  });
});

describe('fallbacks', () => {
  const project = sfProject();

  it('sidecar with offset is used when the clip has no date', () => {
    const r = resolveCaptureTime(
      meta({ isVideo: true, sidecarCreationDate: '2026:11:02 14:30:12-08:00' }),
      sony,
      null,
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
    expect(r.source).toBe('sidecar');
  });

  it('file mtime: last resort, low confidence, video mtime ≈ end so duration is subtracted', () => {
    const r = resolveCaptureTime(
      meta({ isVideo: true, durationSec: 60, fileMtimeMs: Date.parse('2026-11-02T22:31:12Z') }),
      sony,
      null,
      project,
    );
    expect(r.utc).toBe('2026-11-02T22:30:12.000Z');
    expect(r.source).toBe('file-mtime');
    expect(r.confidence).toBe('low');
    expect(codes(r)).toContain('mtime-fallback');
  });

  it('no usable date at all: confidence none, no utc', () => {
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '0000:00:00 00:00:00' }),
      sony,
      null,
      project,
    );
    expect(r).toMatchObject({ utc: null, local: null, source: null, confidence: 'none' });
    expect(codes(r)).toEqual(['invalid-date', 'no-date']);
  });
});

describe('implausible dates', () => {
  const project = sfProject();

  it('camera reset to 2000-01-01 is flagged (before 2005, camera default, outside project)', () => {
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '2000:01:01 00:00:05' }),
      sony,
      clock(120),
      project,
    );
    expect(r.implausible).toBe(true);
    expect(r.confidence).toBe('low');
    expect(codes(r)).toEqual(
      expect.arrayContaining([
        'implausible-before-2005',
        'implausible-outside-project',
        'implausible-camera-default',
      ]),
    );
  });

  it('a date before 2005 is flagged', () => {
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '2003:05:05 12:00:00', offsetTimeOriginal: '+02:00' }),
      sony,
      null,
      project,
    );
    expect(codes(r)).toContain('implausible-before-2005');
  });

  it('far outside the project window is flagged, a few days before start is not (Day 00)', () => {
    const far = resolveCaptureTime(
      meta({ dateTimeOriginal: '2027:06:01 12:00:00', offsetTimeOriginal: '-07:00' }),
      sony,
      null,
      project,
    );
    expect(far.implausible).toBe(true);
    expect(codes(far)).toEqual(['implausible-outside-project']);
    const near = resolveCaptureTime(
      meta({ dateTimeOriginal: '2026:10:15 12:00:00', offsetTimeOriginal: '-07:00' }),
      sony,
      null,
      project,
    );
    expect(near.implausible).toBe(false);
  });

  it('a real New Year shot inside the project stays plausible', () => {
    const ny = sfProject({ startDate: '2026-12-28', endDate: '2027-01-03' });
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '2027:01:01 00:10:00', offsetTimeOriginal: '-08:00' }),
      sony,
      null,
      ny,
    );
    expect(r.implausible).toBe(false);
  });

  it('the margin is configurable', () => {
    const r = resolveCaptureTime(
      meta({ dateTimeOriginal: '2026:10:15 12:00:00', offsetTimeOriginal: '-07:00' }),
      sony,
      null,
      project,
      { implausibleMarginDays: 7 },
    );
    expect(r.implausible).toBe(true);
  });
});
