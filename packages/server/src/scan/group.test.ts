import fs from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import type { MediaGroup, ScanEntry } from '@dit/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isDitError } from '../errors/index.js';
import { classify } from './classify.js';
import { BURST_MIN_COUNT, groupItems, SPLIT_MAX_BYTES } from './group.js';
import { scanSource } from './scanner.js';

let root: string;

/** Writes tiny files; `mtimeSec` (optional) sets the modification time. */
async function put(rel: string, opts: { bytes?: number; mtimeSec?: number } = {}): Promise<void> {
  const abs = nodePath.join(root, ...rel.split('/'));
  await fs.mkdir(nodePath.dirname(abs), { recursive: true });
  await fs.writeFile(abs, Buffer.alloc(opts.bytes ?? 1));
  if (opts.mtimeSec !== undefined) await fs.utimes(abs, opts.mtimeSec, opts.mtimeSec);
}

async function groups(): Promise<MediaGroup[]> {
  return groupItems((await scanSource(root)).entries);
}

function only(gs: MediaGroup[], primary: string): MediaGroup {
  const g = gs.find((x) => x.primary === primary);
  if (g === undefined) throw new Error(`no group with primary ${primary}: ${JSON.stringify(gs)}`);
  return g;
}

beforeEach(async () => {
  root = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-group-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('groupItems', () => {
  it('keeps RAW + JPEG with the same name together (RAW primary) with its XMP', async () => {
    await put('DCIM/100MSDCF/DSC00001.ARW');
    await put('DCIM/100MSDCF/dsc00001.jpg');
    await put('DCIM/100MSDCF/DSC00001.xmp');
    await put('DCIM/101MSDCF/DSC00001.JPG'); // other folder: a different photo
    const gs = await groups();
    expect(only(gs, 'DCIM/100MSDCF/DSC00001.ARW')).toEqual({
      groupId: 'DCIM/100MSDCF/DSC00001.ARW',
      kind: 'raw-jpeg',
      members: [
        'DCIM/100MSDCF/DSC00001.ARW',
        'DCIM/100MSDCF/DSC00001.xmp',
        'DCIM/100MSDCF/dsc00001.jpg',
      ],
      primary: 'DCIM/100MSDCF/DSC00001.ARW',
      unitRoot: null,
      flags: [],
      sequenceId: null,
    });
    expect(only(gs, 'DCIM/101MSDCF/DSC00001.JPG').kind).toBe('single');
    expect(gs).toHaveLength(2);
  });

  it('pairs a Live Photo HEIC with its short MOV, but not with a large MOV', async () => {
    await put('DCIM/100APPLE/IMG_0001.HEIC');
    await put('DCIM/100APPLE/IMG_0001.MOV', { bytes: 2048 });
    const gs = await groups();
    expect(gs).toMatchObject([
      {
        kind: 'live-photo',
        primary: 'DCIM/100APPLE/IMG_0001.HEIC',
        members: ['DCIM/100APPLE/IMG_0001.HEIC', 'DCIM/100APPLE/IMG_0001.MOV'],
      },
    ]);

    const big: ScanEntry[] = [
      {
        relPath: 'A/IMG_1.HEIC',
        absPath: '/a',
        name: 'IMG_1.HEIC',
        ext: 'heic',
        sizeBytes: 1,
        mtimeMs: 0,
        birthtimeMs: 0,
      },
      {
        relPath: 'A/IMG_1.MOV',
        absPath: '/b',
        name: 'IMG_1.MOV',
        ext: 'mov',
        sizeBytes: 60 * 1024 ** 2,
        mtimeMs: 0,
        birthtimeMs: 0,
      },
    ];
    expect(groupItems(big).map((g) => g.kind)).toEqual(['single', 'single']);
  });

  it('groups GoPro chapters (HERO6+ GX/GH and HERO≤5 GOPR/GPnn) in recording order', async () => {
    for (const n of ['GX030007', 'GX010007', 'GX020007', 'GH010008', 'GH020008', 'GX010009']) {
      await put(`DCIM/100GOPRO/${n}.MP4`);
    }
    await put('DCIM/100GOPRO/GP020010.MP4');
    await put('DCIM/100GOPRO/GOPR0010.MP4');
    await put('DCIM/100GOPRO/GP010010.MP4');
    await put('DCIM/100GOPRO/GX010007.THM'); // excluded, not grouped
    await put('DCIM/100GOPRO/GL010007.LRV'); // proxy, not grouped
    const gs = await groups();
    const d = 'DCIM/100GOPRO/';
    expect(only(gs, `${d}GX010007.MP4`)).toMatchObject({
      kind: 'chapters',
      members: [`${d}GX010007.MP4`, `${d}GX020007.MP4`, `${d}GX030007.MP4`],
    });
    expect(only(gs, `${d}GH010008.MP4`).members).toEqual([`${d}GH010008.MP4`, `${d}GH020008.MP4`]);
    expect(only(gs, `${d}GOPR0010.MP4`).members).toEqual([
      `${d}GOPR0010.MP4`,
      `${d}GP010010.MP4`,
      `${d}GP020010.MP4`,
    ]);
    expect(only(gs, `${d}GX010009.MP4`).kind).toBe('single');
    expect(gs).toHaveLength(4);
  });

  it('groups generic FAT32 4 GB splits (synthetic sizes: real 4 GiB files are not created)', () => {
    const full = SPLIT_MAX_BYTES - 1024 ** 2;
    const mk = (name: string, sizeBytes: number, mtimeMs: number): ScanEntry => ({
      relPath: `DCIM/100MEDIA/${name}`,
      absPath: `/x/${name}`,
      name,
      ext: 'mp4',
      sizeBytes,
      mtimeMs,
      birthtimeMs: 0,
    });
    const entries = [
      mk('DJI_0003.MP4', 1000, 3_000_000), // separate clip after the chain
      mk('DJI_0001.MP4', full, 1_000_000),
      mk('DJI_0002.MP4', 500, 1_500_000), // last chunk, smaller
      mk('DJI_0004.MP4', 2000, 4_000_000), // 0003 is not full size → 0004 is not part of it
      mk('DJI_0010.MP4', full, 9_000_000),
      mk('DJI_0011.MP4', full, 1_000), // older than 0010 → not its continuation
    ];
    const gs = groupItems(entries);
    expect(only(gs, 'DCIM/100MEDIA/DJI_0001.MP4')).toMatchObject({
      kind: 'chapters',
      members: ['DCIM/100MEDIA/DJI_0001.MP4', 'DCIM/100MEDIA/DJI_0002.MP4'],
    });
    expect(gs.filter((g) => g.kind === 'single').map((g) => g.primary)).toEqual([
      'DCIM/100MEDIA/DJI_0003.MP4',
      'DCIM/100MEDIA/DJI_0004.MP4',
      'DCIM/100MEDIA/DJI_0010.MP4',
      'DCIM/100MEDIA/DJI_0011.MP4',
    ]);
  });

  it('keeps a RED .RDC folder together as one structured clip', async () => {
    const rdc = 'RED/A001_0101AB.RDM/A001_C001_0101AB.RDC';
    await put(`${rdc}/A001_C001_0101AB_002.R3D`);
    await put(`${rdc}/A001_C001_0101AB_001.R3D`);
    await put(`${rdc}/A001_C001_0101AB.RMD`);
    await put(`${rdc}/._A001_C001_0101AB_001.R3D`); // junk stays excluded
    const gs = await groups();
    expect(gs).toEqual([
      {
        groupId: `${rdc}/A001_C001_0101AB_001.R3D`,
        kind: 'structured-clip',
        members: [
          `${rdc}/A001_C001_0101AB_001.R3D`,
          `${rdc}/A001_C001_0101AB.RMD`,
          `${rdc}/A001_C001_0101AB_002.R3D`,
        ],
        primary: `${rdc}/A001_C001_0101AB_001.R3D`,
        unitRoot: rdc,
        flags: [],
        sequenceId: null,
      },
    ]);
  });

  it('keeps each Panasonic P2 clip (video, audio channels, XML, icon, proxy) as a structured unit', async () => {
    for (const f of [
      'VIDEO/0001AB.MXF',
      'AUDIO/0001AB00.MXF',
      'AUDIO/0001AB01.MXF',
      'CLIP/0001AB.XML',
      'ICON/0001AB.BMP',
      'PROXY/0001AB.MP4',
      'VIDEO/0002CD.MXF',
      'AUDIO/0002CD00.MXF',
    ]) {
      await put(`CONTENTS/${f}`);
    }
    const gs = await groups();
    expect(gs.map((g) => [g.kind, g.primary, g.unitRoot, g.members.length])).toEqual([
      ['structured-clip', 'CONTENTS/VIDEO/0001AB.MXF', 'CONTENTS', 6],
      ['structured-clip', 'CONTENTS/VIDEO/0002CD.MXF', 'CONTENTS', 2],
    ]);
  });

  it('pairs Insta360 lens files _00_ (primary) and _10_', async () => {
    await put('DCIM/Camera01/VID_20260101_120000_00_001.insv');
    await put('DCIM/Camera01/VID_20260101_120000_10_001.insv');
    await put('DCIM/Camera01/VID_20260101_130000_00_002.insv'); // partner missing
    const gs = await groups();
    expect(gs).toMatchObject([
      {
        kind: 'insta360-pair',
        members: [
          'DCIM/Camera01/VID_20260101_120000_00_001.insv',
          'DCIM/Camera01/VID_20260101_120000_10_001.insv',
        ],
      },
      { kind: 'single', primary: 'DCIM/Camera01/VID_20260101_130000_00_002.insv' },
    ]);
  });

  it('attaches sidecars to their primary (DJI SRT, Sony M01.XML, XMP by stem or full name)', async () => {
    await put('DCIM/DJI_001/DJI_0001.MP4');
    await put('DCIM/DJI_001/DJI_0001.SRT');
    await put('DCIM/DJI_001/DJI_0001.JPG'); // same stem photo: SRT prefers the video
    await put('PRIVATE/M4ROOT/CLIP/C0001.MP4');
    await put('PRIVATE/M4ROOT/CLIP/C0001M01.XML');
    await put('DCIM/100CANON/IMG_0001.CR3');
    await put('DCIM/100CANON/IMG_0001.CR3.xmp');
    await put('DCIM/100CANON/ORPHAN.XMP');
    const gs = await groups();
    expect(only(gs, 'DCIM/DJI_001/DJI_0001.MP4')).toMatchObject({
      kind: 'sidecar-bundle',
      members: ['DCIM/DJI_001/DJI_0001.MP4', 'DCIM/DJI_001/DJI_0001.SRT'],
    });
    expect(only(gs, 'DCIM/DJI_001/DJI_0001.JPG').kind).toBe('single');
    expect(only(gs, 'PRIVATE/M4ROOT/CLIP/C0001.MP4')).toMatchObject({
      kind: 'sidecar-bundle',
      members: ['PRIVATE/M4ROOT/CLIP/C0001.MP4', 'PRIVATE/M4ROOT/CLIP/C0001M01.XML'],
    });
    expect(only(gs, 'DCIM/100CANON/IMG_0001.CR3').members).toEqual([
      'DCIM/100CANON/IMG_0001.CR3',
      'DCIM/100CANON/IMG_0001.CR3.xmp',
    ]);
    expect(only(gs, 'DCIM/100CANON/ORPHAN.XMP')).toMatchObject({
      kind: 'single',
      members: ['DCIM/100CANON/ORPHAN.XMP'],
    });
    expect(gs).toHaveLength(5);
  });

  it(`flags a burst/timelapse of ≥ ${String(BURST_MIN_COUNT)} sequential JPEGs taken close together`, async () => {
    const t0 = 1_700_000_000;
    for (let i = 1; i <= BURST_MIN_COUNT; i++) {
      await put(`DCIM/100MSDCF/DSC${String(i).padStart(5, '0')}.JPG`, { mtimeSec: t0 + i });
    }
    await put('DCIM/100MSDCF/DSC00001.ARW', { mtimeSec: t0 + 1 }); // RAW+JPEG group gets flagged too
    // 49 close shots then a pause: not a burst.
    for (let i = 1; i <= BURST_MIN_COUNT - 1; i++) {
      await put(`DCIM/101MSDCF/DSC${String(i).padStart(5, '0')}.JPG`, { mtimeSec: t0 + i });
    }
    await put(`DCIM/101MSDCF/DSC${String(BURST_MIN_COUNT).padStart(5, '0')}.JPG`, {
      mtimeSec: t0 + 3600,
    });
    const gs = await groups();
    const burst = gs.filter((g) => g.flags.includes('burst-sequence'));
    expect(burst).toHaveLength(BURST_MIN_COUNT);
    expect(burst.every((g) => g.primary.startsWith('DCIM/100MSDCF/'))).toBe(true);
    expect(new Set(burst.map((g) => g.sequenceId))).toEqual(
      new Set(['DCIM/100MSDCF/DSC00001.JPG']),
    );
    expect(only(gs, 'DCIM/100MSDCF/DSC00001.ARW')).toMatchObject({
      kind: 'raw-jpeg',
      flags: ['burst-sequence'],
    });
    expect(
      gs.filter((g) => g.primary.startsWith('DCIM/101MSDCF/')).every((g) => g.flags.length === 0),
    ).toBe(true);
  });

  it('never groups excluded files and puts every included file in exactly one group', async () => {
    for (const f of [
      'DCIM/100MSDCF/DSC00001.ARW',
      'DCIM/100MSDCF/DSC00001.JPG',
      'DCIM/100GOPRO/GX010001.MP4',
      'DCIM/100GOPRO/GX020001.MP4',
      'DCIM/100GOPRO/GX010001.THM',
      'PRIVATE/M4ROOT/SUB/C0001S03.MP4',
      'DCIM/.DS_Store',
      'notes.txt',
    ]) {
      await put(f);
    }
    const { entries } = await scanSource(root);
    const included = entries
      .filter((e) => classify(e).excludeReason === undefined)
      .map((e) => e.relPath);
    const grouped = groupItems(entries).flatMap((g) => g.members);
    expect([...grouped].sort()).toEqual([...included].sort());
    expect(new Set(grouped).size).toBe(grouped.length);
  });

  it('rejects mismatched classification arrays', () => {
    const c = classify({
      relPath: 'a',
      absPath: '/a',
      name: 'a',
      ext: '',
      sizeBytes: 1,
      mtimeMs: 0,
      birthtimeMs: 0,
    });
    let err: unknown;
    try {
      groupItems([], [c]);
    } catch (e) {
      err = e;
    }
    expect(isDitError(err, 'INVALID_INPUT')).toBe(true);
  });
});
