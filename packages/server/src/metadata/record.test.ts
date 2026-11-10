import { describe, expect, it } from 'vitest';
import { toMetadataRecord } from './record.js';

describe('toMetadataRecord', () => {
  it('maps an A6400 ARW raw dump (InternalSerialNumber as body id, raw wall-clock kept)', () => {
    const r = toMetadataRecord('/x/DSC09365.ARW', {
      'IFD0:Make': 'SONY',
      'IFD1:Make': 'SONY',
      'IFD0:Model': 'ILCE-6400',
      'Sony:InternalSerialNumber': '9dfe0000d20d',
      'ExifIFD:DateTimeOriginal': '2026:08:08 10:19:17',
      'ExifIFD:OffsetTimeOriginal': '+01:00',
      'ExifIFD:CreateDate': '2026:08:08 10:19:17',
      'SubIFD:ImageWidth': 6048,
      'SubIFD:ImageHeight': 4024,
      'Composite:ImageSize': '6048 4024',
      'System:FileModifyDate': '2026:08:08 07:19:16Z',
      'File:MIMEType': 'image/x-sony-arw',
      'File:FileType': 'ARW',
      errors: [],
      warnings: [],
    });
    expect(r).toMatchObject({
      path: '/x/DSC09365.ARW',
      make: 'SONY',
      model: 'ILCE-6400',
      bodySerial: '9dfe0000d20d',
      isVideo: false,
      dateTimeOriginal: '2026:08:08 10:19:17',
      offsetTimeOriginal: '+01:00',
      subSecTimeOriginal: null,
      gpsDateTime: null,
      width: 6048,
      height: 4024,
      fileMtimeMs: Date.parse('2026-08-08T07:19:16Z'),
      fileType: 'ARW',
      error: null,
    });
  });

  it('prefers the EXIF body serial over the maker-note internal serial', () => {
    const r = toMetadataRecord('/x', {
      'ExifIFD:SerialNumber': '0123',
      'Sony:InternalSerialNumber': 'abc',
    });
    expect(r.bodySerial).toBe('0123');
  });

  it('maps video fields: QuickTime dates, Keys, embedded Sony XML, duration, track size', () => {
    const r = toMetadataRecord('/x/C0001.MP4', {
      'QuickTime:CreateDate': '2026:11:02 22:30:12',
      'Track1:MediaCreateDate': '2026:11:02 22:30:12',
      'Keys:CreationDate': '2026:11:02 14:30:12-08:00',
      'XML:CreationDateValue': '2026:11:03 00:30:12+02:00',
      'XML:DeviceManufacturer': 'Sony',
      'XML:DeviceModelName': 'ILCE-7M4',
      'XML:DeviceSerialNo': 1234567,
      'QuickTime:Duration': 12.5,
      'Track1:ImageWidth': 3840,
      'Track1:ImageHeight': 2160,
      'File:MIMEType': 'video/mp4',
    });
    expect(r).toMatchObject({
      make: 'Sony',
      model: 'ILCE-7M4',
      bodySerial: '1234567',
      isVideo: true,
      quickTimeCreateDate: '2026:11:02 22:30:12',
      quickTimeMediaCreateDate: '2026:11:02 22:30:12',
      keysCreationDate: '2026:11:02 14:30:12-08:00',
      xmlCreationDate: '2026:11:03 00:30:12+02:00',
      durationSec: 12.5,
      width: 3840,
      height: 2160,
      sidecarCreationDate: null,
    });
  });

  it('builds GPS time from the EXIF stamps and ignores Composite approximations', () => {
    const r = toMetadataRecord('/x', {
      'Composite:GPSDateTime': '2026:11:02 22:30:12Z',
      'GPS:GPSDateStamp': '2026:11:02',
      'GPS:GPSTimeStamp': '22:30:13',
      'GPS:GPSLatitude': 37.7749,
      'GPS:GPSLongitude': -122.4194,
    });
    expect(r.gpsDateTime).toBe('2026:11:02 22:30:13Z');
    expect(r.gps).toEqual({ lat: 37.7749, lon: -122.4194 });
    expect(
      toMetadataRecord('/x', { 'Composite:GPSDateTime': '2026:11:02 22:30:12Z' }).gpsDateTime,
    ).toBeNull();
  });

  it('a file ExifTool could not read gets an error and null fields', () => {
    const r = toMetadataRecord('/x', { errors: ['File not found'] });
    expect(r.error).toBe('File not found');
    expect(r.make).toBeNull();
  });
});
