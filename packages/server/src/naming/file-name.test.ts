import { describe, expect, it } from 'vitest';
import { isDitError } from '../errors/index.js';
import {
  buildFileName,
  buildPrefix,
  buildSidecarName,
  cameraNamePart,
  detectPrefix,
} from './index.js';

describe('file rename', () => {
  it('builds {YYYYMMDD}_{HHMMSS}_{Camera}_{OriginalName}.{ext}', () => {
    const r = buildFileName({
      originalName: 'DSC0001.ARW',
      captureLocal: '2026-11-02T14:30:12',
      camera: 'A7IV',
      rename: true,
    });
    expect(r).toEqual({
      name: '20261102_143012_A7IV_DSC0001.ARW',
      prefix: '20261102_143012_A7IV_',
      prefixAdded: true,
      notes: [],
    });
  });

  it('keeps extension case and ignores sub-seconds', () => {
    expect(
      buildFileName({
        originalName: 'c0001.mp4',
        captureLocal: '2026-11-02T15:18:40.250',
        camera: 'FX3',
        rename: true,
      }).name,
    ).toBe('20261102_151840_FX3_c0001.mp4');
  });

  it('leaves the original name when renaming is off', () => {
    const r = buildFileName({
      originalName: 'DSC0001.ARW',
      captureLocal: '2026-11-02T14:30:12',
      camera: 'A7IV',
      rename: false,
    });
    expect(r).toEqual({ name: 'DSC0001.ARW', prefix: null, prefixAdded: false, notes: [] });
  });

  it('does not add a second prefix to an already renamed file', () => {
    const r = buildFileName({
      originalName: '20261102_143012_A7IV_DSC0001.ARW',
      captureLocal: '2026-11-05T10:00:00',
      camera: 'A7IV-B',
      rename: true,
    });
    expect(r.name).toBe('20261102_143012_A7IV_DSC0001.ARW');
    expect(r.prefix).toBe('20261102_143012_A7IV_');
    expect(r.prefixAdded).toBe(false);
  });

  it('detectPrefix requires a plausible date/time and a non-empty rest', () => {
    expect(detectPrefix('20261102_143012_A7IV-A_DSC0001.ARW')).toBe('20261102_143012_A7IV-A_');
    expect(detectPrefix('20261302_143012_A7IV_DSC0001.ARW')).toBeNull();
    expect(detectPrefix('20261102_253012_A7IV_DSC0001.ARW')).toBeNull();
    expect(detectPrefix('20261102_143012.jpg')).toBeNull();
    expect(detectPrefix('20261102_143012_A7IV_')).toBeNull();
    expect(detectPrefix('DJI_20261102143012_0001_D.MP4')).toBeNull();
    expect(detectPrefix('VID_20261102_143012_00_001.insv')).toBeNull();
  });

  it('camera labels cannot break the prefix', () => {
    expect(cameraNamePart('A7 IV_B')).toBe('A7-IV-B');
    expect(cameraNamePart('Mavic:3')).toBe('Mavic-3');
    expect(cameraNamePart('  ')).toBe('Unknown');
    const prefix = buildPrefix('2026-11-02T14:30:12', 'A7 IV_B');
    expect(detectPrefix(`${prefix}DSC0001.ARW`)).toBe(prefix);
  });

  it('rejects an invalid capture time', () => {
    for (const t of ['2026-11-02 14:30:12', '2026-11-02T24:00:00', '2026-00-02T10:00:00']) {
      try {
        buildPrefix(t, 'A7IV');
        expect.unreachable();
      } catch (e) {
        expect(isDitError(e, 'INVALID_INPUT')).toBe(true);
      }
    }
  });

  it('sanitizes the resulting name visibly', () => {
    const r = buildFileName({
      originalName: 'clip:1.MP4',
      captureLocal: '2026-11-02T14:30:12',
      camera: 'X',
      rename: true,
    });
    expect(r.name).toBe('20261102_143012_X_clip-1.MP4');
    expect(r.notes).toHaveLength(1);
  });

  it('normalizes names to NFC', () => {
    const r = buildFileName({
      originalName: 'Brașov.JPG',
      captureLocal: '2026-11-02T14:30:12',
      camera: 'X',
      rename: false,
    });
    expect(r.name).toBe('Brașov.JPG');
  });
});

describe('sidecars share the primary prefix', () => {
  const primary = buildFileName({
    originalName: 'C0001.MP4',
    captureLocal: '2026-11-02T15:18:40',
    camera: 'FX3',
    rename: true,
  });

  it('Sony XML, XMP, SRT and the JPEG of a RAW pair', () => {
    expect(buildSidecarName(primary.prefix, 'C0001M01.XML').name).toBe(
      '20261102_151840_FX3_C0001M01.XML',
    );
    expect(buildSidecarName(primary.prefix, 'C0001.xmp').name).toBe(
      '20261102_151840_FX3_C0001.xmp',
    );
    expect(buildSidecarName(primary.prefix, 'DJI_0001.SRT').name).toBe(
      '20261102_151840_FX3_DJI_0001.SRT',
    );
  });

  it('a sidecar already carrying the prefix is not prefixed again', () => {
    const r = buildSidecarName(primary.prefix, '20261102_151840_FX3_C0001M01.XML');
    expect(r.name).toBe('20261102_151840_FX3_C0001M01.XML');
    expect(r.prefixAdded).toBe(false);
  });

  it('follows a detected (pre-existing) primary prefix', () => {
    const p = buildFileName({
      originalName: '20261102_143012_A7IV_DSC0001.ARW',
      captureLocal: '2026-11-09T00:00:00',
      camera: 'Z',
      rename: true,
    });
    expect(buildSidecarName(p.prefix, 'DSC0001.JPG').name).toBe('20261102_143012_A7IV_DSC0001.JPG');
  });

  it('keeps the original name when renaming is off', () => {
    expect(buildSidecarName(null, 'C0001M01.XML').name).toBe('C0001M01.XML');
  });
});
