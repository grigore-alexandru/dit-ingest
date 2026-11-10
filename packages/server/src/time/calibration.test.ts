import { describe, expect, it } from 'vitest';
import { calibrateFromGps, clockFromCalibration, selectCalibrationSamples } from './calibration.js';
import { cameraKeyFor, modelKeyFor } from './camera-key.js';
import { parseMetaDateTime, parseOffset, parseSubSecMs } from './parse.js';
import { profileFor } from './profiles.js';

describe('calibrateFromGps', () => {
  it('measures the camera clock offset (median, whole minutes) and marks it consistent', () => {
    const [cal] = calibrateFromGps([
      {
        cameraKey: 'A',
        dateTimeOriginal: '2026:11:03 00:30:12',
        gpsDateTime: '2026:11:02 22:30:12Z',
      },
      {
        cameraKey: 'A',
        dateTimeOriginal: '2026:11:03 08:00:40',
        gpsDateTime: '2026:11:03 06:00:00Z',
      },
      {
        cameraKey: 'A',
        dateTimeOriginal: '2026:11:03 10:00:00',
        gpsDateTime: '2026:11:03 08:00:00Z',
      },
    ]);
    expect(cal).toEqual({
      cameraKey: 'A',
      offsetMinutes: 120,
      sampleCount: 3,
      spreadMinutes: 1,
      consistent: true,
    });
    expect(clockFromCalibration(cal ?? expect.unreachable())).toEqual({
      cameraKey: 'A',
      offsetMinutes: 120,
      source: 'gps-calibration',
    });
  });

  it('a camera 9 hours behind gives −540', () => {
    const [cal] = calibrateFromGps([
      {
        cameraKey: 'B',
        dateTimeOriginal: '2026:11:02 13:30:00',
        gpsDateTime: '2026:11:02 22:30:00Z',
      },
    ]);
    expect(cal?.offsetMinutes).toBe(-540);
  });

  it('inconsistent samples are not applied automatically; unparseable samples are skipped', () => {
    const cals = calibrateFromGps([
      {
        cameraKey: 'C',
        dateTimeOriginal: '2026:11:03 00:30:00',
        gpsDateTime: '2026:11:02 22:30:00Z',
      },
      {
        cameraKey: 'C',
        dateTimeOriginal: '2026:11:03 01:30:00',
        gpsDateTime: '2026:11:02 22:30:00Z',
      },
      { cameraKey: 'D', dateTimeOriginal: null, gpsDateTime: '2026:11:02 22:30:00Z' },
    ]);
    expect(cals).toHaveLength(1);
    expect(cals[0]).toMatchObject({ cameraKey: 'C', consistent: false, spreadMinutes: 60 });
    expect(clockFromCalibration(cals[0] ?? expect.unreachable())).toBeNull();
  });
});

describe('selectCalibrationSamples', () => {
  const item = (cameraKey: string, timeMs: number | null, hasGps = false) => ({
    cameraKey,
    timeMs,
    hasGps,
    id: `${cameraKey}${String(timeMs)}`,
  });

  it('spreads samples over the time range per camera (first, middle, last)', () => {
    const items = Array.from({ length: 10 }, (_, i) => item('A', i));
    expect(
      selectCalibrationSamples(items)
        .get('A')
        ?.map((i) => i.timeMs),
    ).toEqual([0, 5, 9]);
  });

  it('prefers GPS-tagged files, fills the rest, keeps camera order, handles small groups', () => {
    const items = [
      item('B', 1),
      ...Array.from({ length: 8 }, (_, i) => item('A', i * 10)),
      item('A', 33, true),
      item('A', 77, true),
      item('B', 2),
    ];
    const out = selectCalibrationSamples(items);
    expect([...out.keys()]).toEqual(['B', 'A']);
    expect(out.get('A')?.map((i) => i.timeMs)).toEqual([0, 33, 77]);
    expect(out.get('B')?.map((i) => i.timeMs)).toEqual([1, 2]);
    expect(
      selectCalibrationSamples(items, 1)
        .get('A')
        ?.map((i) => i.timeMs),
    ).toEqual([33]);
  });

  it('files without a time sort last', () => {
    const out = selectCalibrationSamples([item('A', null), item('A', 5)], 3);
    expect(out.get('A')?.map((i) => i.timeMs)).toEqual([5, null]);
  });
});

describe('parsing raw metadata dates', () => {
  it('parses ExifTool and ISO forms, with and without offsets', () => {
    expect(parseMetaDateTime('2026:08:08 10:19:17')).toMatchObject({ offsetMinutes: null });
    expect(parseMetaDateTime('2026:08:08 10:19:17')?.wall.toString()).toBe('2026-08-08T10:19:17');
    expect(parseMetaDateTime('2026:08:08 10:19:17.25+01:00')?.wall.millisecond).toBe(250);
    expect(parseMetaDateTime('2026:08:08 10:19:17+01:00')?.offsetMinutes).toBe(60);
    expect(parseMetaDateTime('2021-12-26T09:56:58-06:00')?.offsetMinutes).toBe(-360);
    expect(parseMetaDateTime('2026:08:08 07:19:16Z')?.offsetMinutes).toBe(0);
  });

  it('rejects all-zero, out-of-range and garbage values', () => {
    expect(parseMetaDateTime('0000:00:00 00:00:00')).toBeNull();
    expect(parseMetaDateTime('2026:13:01 00:00:00')).toBeNull();
    expect(parseMetaDateTime('2026:02:30 00:00:00')).toBeNull();
    expect(parseMetaDateTime('yesterday')).toBeNull();
    expect(parseMetaDateTime(null)).toBeNull();
  });

  it('parses offsets and sub-seconds', () => {
    expect(parseOffset('+05:30')).toBe(330);
    expect(parseOffset('-0800')).toBe(-480);
    expect(parseOffset('Z')).toBe(0);
    expect(parseOffset('')).toBeNull();
    expect(parseOffset('+25:00')).toBeNull();
    expect(parseSubSecMs('05')).toBe(50);
    expect(parseSubSecMs('5')).toBe(500);
    expect(parseSubSecMs('123456')).toBe(123);
    expect(parseSubSecMs('x')).toBeNull();
  });
});

describe('camera keys and profiles', () => {
  it('keys a body by make, model and serial (normalized)', () => {
    expect(cameraKeyFor({ make: 'SONY ', model: 'ILCE-6400', bodySerial: '9dfe0000d20d' })).toBe(
      'SONY|ILCE-6400|9DFE0000D20D',
    );
    expect(cameraKeyFor({ make: 'Apple', model: 'iPhone 15 Pro', bodySerial: null })).toBe(
      'APPLE|IPHONE 15 PRO|',
    );
    expect(cameraKeyFor({ make: null, model: null, bodySerial: null })).toBe('UNKNOWN||');
    expect(modelKeyFor({ make: 'Sony', model: 'ILCE-7M4' })).toBe('SONY|ILCE-7M4');
  });

  it('maps makers to the research profiles', () => {
    expect(profileFor({ make: 'SONY', model: 'ILCE-7M4' }).videoCreateDate).toBe('camera-utc');
    expect(profileFor({ make: 'Canon', model: 'Canon EOS R5' }).id).toBe('canon');
    expect(profileFor({ make: 'NIKON CORPORATION', model: 'NIKON Z 6_2' }).id).toBe('nikon-z');
    expect(profileFor({ make: 'NIKON CORPORATION', model: 'NIKON D850' }).id).toBe('nikon');
    expect(profileFor({ make: 'Apple', model: 'iPhone 15 Pro' }).videoCreateDate).toBe('true-utc');
    expect(profileFor({ make: 'Google', model: 'Pixel 8' })).toMatchObject({
      id: 'android',
      createDateAt: 'end',
    });
    expect(profileFor({ make: 'GoPro', model: 'HERO11 Black' }).videoCreateDate).toBe('wall-clock');
    expect(profileFor({ make: 'DJI', model: 'FC3582' })).toMatchObject({
      id: 'dji-drone',
      createDateAt: 'end',
    });
    expect(profileFor({ make: 'DJI', model: 'OsmoAction4' }).id).toBe('dji-osmo');
    expect(profileFor({ make: 'Panasonic', model: 'DC-GH5M2' }).videoCreateDate).toBe('wall-clock');
    expect(profileFor({ make: null, model: null })).toMatchObject({
      id: 'unknown',
      videoCreateDate: 'ambiguous',
    });
    expect(profileFor({ make: 'SONY', model: 'ILCE-7M4' }).verified).toBe(false);
  });
});
