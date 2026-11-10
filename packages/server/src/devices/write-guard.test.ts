import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isDitError } from '../errors/index.js';
import { createWriteGuard } from './write-guard.js';

const identity = (p: string): string => p;

describe('createWriteGuard (pure paths)', () => {
  it('blocks the source root and anything inside it; allows siblings with a common prefix', () => {
    const g = createWriteGuard(() => ['/Volumes/CARD'], { platform: 'linux', realpath: identity });
    for (const p of [
      '/Volumes/CARD',
      '/Volumes/CARD/',
      '/Volumes/CARD/DCIM/x.part',
      '/Volumes/CARD/a/../b',
    ]) {
      expect(() => {
        g.assertWritable(p);
      }).toThrow(expect.objectContaining({ code: 'SOURCE_WRITE_FORBIDDEN' }) as Error);
    }
    expect(() => {
      g.assertWritable('/Volumes/CARD2/x');
    }).not.toThrow();
    expect(() => {
      g.assertWritable('/Volumes/CARD/../T7/x');
    }).not.toThrow();
  });

  it('is case-insensitive and NFC-normalized on macOS', () => {
    const g = createWriteGuard(() => ['/Volumes/Card Ș'.normalize('NFD')], {
      platform: 'darwin',
      realpath: identity,
    });
    expect(g.sourceContaining('/volumes/CARD ș/DCIM')).toBe('/Volumes/Card Ș'.normalize('NFD'));
    // case-sensitive platforms do not fold case
    const linux = createWriteGuard(() => ['/mnt/Card'], { platform: 'linux', realpath: identity });
    expect(linux.sourceContaining('/mnt/card/x')).toBeNull();
  });

  it('handles Windows drive letters, separators and case', () => {
    const g = createWriteGuard(() => ['E:\\'], { platform: 'win32', realpath: identity });
    expect(() => {
      g.assertWritable('e:/DCIM/100CANON/x.jpg');
    }).toThrow(expect.objectContaining({ code: 'SOURCE_WRITE_FORBIDDEN' }) as Error);
    expect(() => {
      g.assertWritable('\\\\?\\E:\\DCIM');
    }).toThrow(expect.objectContaining({ code: 'SOURCE_WRITE_FORBIDDEN' }) as Error);
    expect(g.sourceContaining('F:\\Footage')).toBeNull();
  });

  it('reads the source list on every call and rejects relative paths', () => {
    const sources: string[] = [];
    const g = createWriteGuard(() => sources, { platform: 'linux', realpath: identity });
    expect(g.sourceContaining('/media/card/x')).toBeNull();
    sources.push('/media/card');
    expect(g.sourceContaining('/media/card/x')).toBe('/media/card');
    try {
      g.assertWritable('relative/x');
      expect.unreachable();
    } catch (e) {
      expect(isDitError(e, 'INVALID_INPUT')).toBe(true);
    }
  });
});

describe('createWriteGuard (real filesystem)', () => {
  let tmp = '';
  beforeAll(() => {
    tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-guard-'));
    fs.mkdirSync(nodePath.join(tmp, 'card', 'DCIM'), { recursive: true });
    fs.mkdirSync(nodePath.join(tmp, 'dest'));
    fs.symlinkSync(
      nodePath.join(tmp, 'card', 'DCIM'),
      nodePath.join(tmp, 'dest', 'sneaky'),
      'junction',
    );
  });
  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('follows symlinks that point into a source, even for not-yet-created files', () => {
    const g = createWriteGuard(() => [nodePath.join(tmp, 'card')]);
    expect(() => {
      g.assertWritable(nodePath.join(tmp, 'dest', 'sneaky', 'new', 'file.part'));
    }).toThrow(expect.objectContaining({ code: 'SOURCE_WRITE_FORBIDDEN' }) as Error);
    expect(() => {
      g.assertWritable(nodePath.join(tmp, 'dest', 'Project', 'file.part'));
    }).not.toThrow();
  });
});
