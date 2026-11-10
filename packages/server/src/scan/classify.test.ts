import fs from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import type { Classification, ScanEntry } from '@dit/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classify } from './classify.js';
import { scanSource } from './scanner.js';

type Expect = [category: Classification['category'], role: Classification['role'], reason?: string];

/** Every classification rule of the spec, as a file on a synthetic card. */
const CASES: Record<string, Expect> = {
  // Photos (case-insensitive extensions)
  'DCIM/100MSDCF/DSC00001.ARW': ['photo', 'primary'],
  'DCIM/100MSDCF/dsc00002.arw': ['photo', 'primary'],
  'DCIM/100CANON/IMG_0001.CR3': ['photo', 'primary'],
  'DCIM/100CANON/IMG_0002.CR2': ['photo', 'primary'],
  'DCIM/100NIKON/DSC_0001.NEF': ['photo', 'primary'],
  'DCIM/100_FUJI/DSCF0001.RAF': ['photo', 'primary'],
  'DCIM/100_FUJI/DSCF0002.dng': ['photo', 'primary'],
  'DCIM/100_PANA/P1000001.RW2': ['photo', 'primary'],
  'DCIM/100_PANA/P1000002.JPG': ['photo', 'primary'],
  'DCIM/100_PANA/P1000003.jpeg': ['photo', 'primary'],
  'DCIM/100APPLE/IMG_0001.HEIC': ['photo', 'primary'],
  'DCIM/100MSDCF/DSC00003.HIF': ['photo', 'primary'],
  // Videos
  'DCIM/100GOPRO/GX010001.MP4': ['video', 'primary'],
  'DCIM/100APPLE/IMG_0002.MOV': ['video', 'primary'],
  'XDROOT/Clip/Clip0001.MXF': ['video', 'primary'],
  'BRAW/A001_01011200_C001.braw': ['video', 'primary'],
  'PRIVATE/AVCHD/BDMV/STREAM/00000.MTS': ['video', 'primary'],
  'DCIM/Camera01/VID_20260101_120000_00_001.insv': ['video', 'primary'],
  // Audio
  'ZOOM/230101_001.WAV': ['audio', 'primary'],
  'MIC/DJI_MIC_0001.mp3': ['audio', 'primary'],
  // Useful sidecars
  'DCIM/100MSDCF/DSC00001.XMP': ['photo', 'sidecar'],
  'DCIM/DJI_001/DJI_0001.SRT': ['video', 'sidecar'],
  'PRIVATE/M4ROOT/CLIP/C0001M01.XML': ['video', 'sidecar'],
  // Proxies (skipped, counted)
  'PRIVATE/M4ROOT/SUB/C0001S03.MP4': ['video', 'proxy', 'proxy'],
  'DCIM/100GOPRO/GL010001.LRV': ['video', 'proxy', 'proxy'],
  'DCIM/DJI_001/DJI_0001.LRF': ['video', 'proxy', 'proxy'],
  // Thumbnails and system files
  'DCIM/100GOPRO/GX010001.THM': ['other', 'thumbnail', 'thumbnail'],
  'PRIVATE/M4ROOT/THMBNL/C0001T01.JPG': ['other', 'thumbnail', 'thumbnail'],
  'PRIVATE/AVCHD/AVCHDTN/THUMB.TDT': ['other', 'thumbnail', 'thumbnail'],
  'DCIM/CANONMSC/M0100.CTG': ['other', 'system', 'system'],
  'PRIVATE/M4ROOT/STATUS.BIN': ['other', 'system', 'system'],
  'PRIVATE/M4ROOT/MEDIAPRO.XML': ['other', 'system', 'system'],
  'PRIVATE/SONY/AVINDEX/INDEX.DAT': ['other', 'system', 'system'],
  'PRIVATE/AVCHD/BDMV/CLIPINF/00000.CPI': ['other', 'system', 'system'],
  'PRIVATE/AVCHD/BDMV/PLAYLIST/00000.MPL': ['other', 'system', 'system'],
  'PRIVATE/AVCHD/BDMV/INDEX.BDM': ['other', 'system', 'system'],
  'AVF_INFO/AVIN0001.INP': ['other', 'system', 'system'],
  // Junk
  '._DSC00001.ARW': ['other', 'junk', 'junk'],
  'DCIM/.DS_Store': ['other', 'junk', 'junk'],
  '.metadata_never_index': ['other', 'junk', 'junk'],
  'DCIM/Thumbs.db': ['other', 'junk', 'junk'],
  // Unknown → Other, copied
  'MISC/version.txt': ['other', 'primary'],
  'NIKON001.DSC': ['other', 'primary'],
  'PRIVATE/M4ROOT/GENERAL/STATUS.XML': ['other', 'primary'],
  // Structured clips: everything inside is copied (nothing excluded)
  'RED/A001_0101AB.RDM/A001_C001_0101AB.RDC/A001_C001_0101AB_001.R3D': ['video', 'primary'],
  'RED/A001_0101AB.RDM/A001_C001_0101AB.RDC/A001_C001_0101AB.RMD': ['video', 'sidecar'],
  'CONTENTS/VIDEO/0001AB.MXF': ['video', 'primary'],
  'CONTENTS/AUDIO/0001AB00.MXF': ['video', 'sidecar'],
  'CONTENTS/CLIP/0001AB.XML': ['video', 'sidecar'],
  'CONTENTS/ICON/0001AB.BMP': ['video', 'sidecar'],
  'CONTENTS/PROXY/0001AB.BIN': ['video', 'sidecar'],
};

let root: string;
const byRel = new Map<string, ScanEntry>();

beforeAll(async () => {
  root = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-classify-'));
  for (const rel of Object.keys(CASES)) {
    const abs = nodePath.join(root, ...rel.split('/'));
    await fs.mkdir(nodePath.dirname(abs), { recursive: true });
    await fs.writeFile(abs, 'x');
  }
  await fs.writeFile(nodePath.join(root, 'EMPTY.MP4'), '');
  await fs.writeFile(nodePath.join(root, '._EMPTY.MP4'), '');
  for (const e of (await scanSource(root)).entries) byRel.set(e.relPath, e);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function get(rel: string): ScanEntry {
  const e = byRel.get(rel);
  if (e === undefined) throw new Error(`not scanned: ${rel}`);
  return e;
}

describe('classify', () => {
  it.each(Object.entries(CASES))('%s', (rel, [category, role, reason]) => {
    const c = classify(get(rel));
    expect(c.category).toBe(category);
    expect(c.role).toBe(role);
    expect(c.excludeReason).toBe(reason);
    expect(c.flags).toEqual([]);
  });

  it('keeps the original case of name and ext matching is case-insensitive', () => {
    const e = get('DCIM/100MSDCF/dsc00002.arw');
    expect(e.name).toBe('dsc00002.arw');
    expect(e.ext).toBe('arw');
    expect(get('DCIM/100MSDCF/DSC00001.ARW').ext).toBe('arw');
  });

  it('copies 0-byte files but flags them zero-bytes and possibly-corrupt', () => {
    const c = classify(get('EMPTY.MP4'));
    expect(c).toEqual({
      category: 'video',
      role: 'primary',
      flags: ['zero-bytes', 'possibly-corrupt'],
    });
  });

  it('does not flag excluded 0-byte files (they are not copied)', () => {
    const c = classify(get('._EMPTY.MP4'));
    expect(c.excludeReason).toBe('junk');
    expect(c.flags).toEqual([]);
  });

  it('does not treat MP4 files outside SUB as Sony proxies, nor JPEGs outside THMBNL as thumbnails', () => {
    const base = { absPath: '/x', sizeBytes: 1, mtimeMs: 0, birthtimeMs: 0 };
    expect(
      classify({ ...base, relPath: 'CLIP/C0001S03.MP4', name: 'C0001S03.MP4', ext: 'mp4' }).role,
    ).toBe('primary');
    expect(
      classify({ ...base, relPath: 'DCIM/C0001T01.JPG', name: 'C0001T01.JPG', ext: 'jpg' }).role,
    ).toBe('primary');
  });
});
