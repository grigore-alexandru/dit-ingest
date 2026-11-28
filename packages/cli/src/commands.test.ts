import { describe, expect, it } from 'vitest';
import type { Source } from '@dit/shared';
import { CliError } from './client.js';
import { resolveSources } from './commands.js';

function source(volumeKey: string, label: string): Source {
  return {
    volume: {
      volumeKey,
      mountPath: `/Volumes/${label}`,
      label,
      fsType: 'exfat',
      fsTypeRaw: 'exfat',
      volumeUuid: null,
      volumeSerial: null,
      capacityBytes: 0,
      freeBytes: 0,
      readOnly: false,
      removable: true,
      internal: false,
      kind: 'sd-card',
      physicalDiskKey: null,
      busProtocol: null,
      isDiskImage: false,
      isNetwork: false,
    },
    sourceKind: 'card',
    folderPath: null,
    card: null,
    readerName: null,
    scan: {
      state: 'scanned',
      fileCount: 3,
      totalBytes: 0,
      cameras: [],
      byCategory: [],
      byExtension: [],
      firstCaptureLocal: null,
      lastCaptureLocal: null,
      scannedAt: null,
      error: null,
    },
  };
}

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof CliError ? e.code : 'other';
  }
}

describe('resolveSources', () => {
  const a = source('disk4s1', 'A7IV');
  const b = source('disk5s1', 'FX3');

  it('uses the only attached source', () => {
    expect(resolveSources([a], [])).toEqual(['disk4s1']);
  });

  it('never guesses between two cards: AMBIGUOUS_SOURCE lists the candidates', () => {
    let err: unknown;
    try {
      resolveSources([a, b], []);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CliError);
    const ce = err as CliError;
    expect(ce.code).toBe('AMBIGUOUS_SOURCE');
    expect((ce.details.candidates as { volumeKey: string }[]).map((c) => c.volumeKey)).toEqual([
      'disk4s1',
      'disk5s1',
    ]);
  });

  it('accepts an explicit card by volume key or label', () => {
    expect(resolveSources([a, b], ['fx3'])).toEqual(['disk5s1']);
    expect(resolveSources([a, b], ['disk4s1'])).toEqual(['disk4s1']);
    expect(codeOf(() => resolveSources([a, b], ['nope']))).toBe('NOT_FOUND');
    expect(codeOf(() => resolveSources([], []))).toBe('NOT_FOUND');
  });
});
