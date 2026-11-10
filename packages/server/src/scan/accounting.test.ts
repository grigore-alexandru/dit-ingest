import fs from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isDitError } from '../errors/index.js';
import { accounting } from './accounting.js';
import { classify } from './classify.js';
import { scanSource } from './scanner.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-accounting-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('accounting', () => {
  it('counts every file once: included per category + excluded per reason = total', async () => {
    const files: Record<string, string> = {
      'DCIM/100MSDCF/DSC00001.ARW': 'x',
      'DCIM/100MSDCF/DSC00001.JPG': 'x',
      'DCIM/100MSDCF/DSC00001.XMP': 'x',
      'PRIVATE/M4ROOT/CLIP/C0001.MP4': 'x',
      'PRIVATE/M4ROOT/CLIP/C0002.MP4': '', // 0 bytes: copied, flagged
      'PRIVATE/M4ROOT/SUB/C0001S03.MP4': 'x',
      'PRIVATE/M4ROOT/MEDIAPRO.XML': 'x',
      'DCIM/100GOPRO/GX010001.THM': 'x',
      'ZOOM/A.WAV': 'x',
      '._A.WAV': 'x',
      '.DS_Store': 'x',
      'notes.txt': 'x',
    };
    for (const [rel, content] of Object.entries(files)) {
      const abs = nodePath.join(root, ...rel.split('/'));
      await fs.mkdir(nodePath.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content);
    }
    await fs.mkdir(nodePath.join(root, '.Spotlight-V100'));
    await fs.writeFile(nodePath.join(root, '.Spotlight-V100', 'store.db'), 'x');

    const { entries, skippedOs } = await scanSource(root);
    const acc = accounting(entries, entries.map(classify));
    expect(skippedOs).toEqual(['.Spotlight-V100']);
    expect(acc).toEqual({
      total: 12,
      included: 7,
      byCategory: { photo: 3, video: 2, audio: 1, other: 1 },
      excluded: 5,
      excludedByReason: {
        junk: 2,
        system: 1,
        proxy: 1,
        thumbnail: 1,
        'user-excluded': 0,
        'os-metadata': 0,
      },
      zeroBytes: 1,
      possiblyCorrupt: 1,
    });
    expect(acc.included + acc.excluded).toBe(entries.length);
  });

  it('balances an empty source and rejects mismatched inputs', () => {
    expect(accounting([], [])).toMatchObject({ total: 0, included: 0, excluded: 0 });
    let err: unknown;
    try {
      accounting([], [{ category: 'photo', role: 'primary', flags: [] }]);
    } catch (e) {
      err = e;
    }
    expect(isDitError(err, 'INVALID_INPUT')).toBe(true);
  });
});
