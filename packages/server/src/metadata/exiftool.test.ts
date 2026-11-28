import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { profileFor, resolveCaptureTime, dayFor } from '../time/index.js';
import type { ProjectId, ProjectSettings } from '@dit/shared';
import { EXIFTOOL_OPTIONS, MetadataReader, READ_ARGS } from './exiftool.js';

// ---- synthetic JPEG with a real EXIF block (no external tools needed, works on CI) ----
type Entry = { tag: number; ascii: string } | { tag: number; long: number };

function ifd(entries: Entry[], dataAt: number): { ifd: Buffer; data: Buffer } {
  const sorted = [...entries].sort((a, b) => a.tag - b.tag);
  const ifdBuf = Buffer.alloc(2 + sorted.length * 12 + 4);
  ifdBuf.writeUInt16LE(sorted.length, 0);
  const chunks: Buffer[] = [];
  let dataOff = dataAt;
  sorted.forEach((e, i) => {
    const o = 2 + i * 12;
    ifdBuf.writeUInt16LE(e.tag, o);
    if ('long' in e) {
      ifdBuf.writeUInt16LE(4, o + 2);
      ifdBuf.writeUInt32LE(1, o + 4);
      ifdBuf.writeUInt32LE(e.long, o + 8);
      return;
    }
    const bytes = Buffer.from(`${e.ascii}\0`, 'latin1');
    ifdBuf.writeUInt16LE(2, o + 2);
    ifdBuf.writeUInt32LE(bytes.length, o + 4);
    if (bytes.length <= 4) bytes.copy(ifdBuf, o + 8);
    else {
      ifdBuf.writeUInt32LE(dataOff, o + 8);
      chunks.push(bytes);
      dataOff += bytes.length;
    }
  });
  return { ifd: ifdBuf, data: Buffer.concat(chunks) };
}

function exifJpeg(ifd0: Entry[], exif: Entry[]): Buffer {
  const ifd0Size = 2 + (ifd0.length + 1) * 12 + 4;
  const exifAt = 8 + ifd0Size;
  const exifSize = 2 + exif.length * 12 + 4;
  const data0At = exifAt + exifSize;
  const first = ifd([...ifd0, { tag: 0x8769, long: exifAt }], data0At);
  const second = ifd(exif, data0At + first.data.length);
  const header = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
  const tiff = Buffer.concat([header, first.ifd, second.ifd, first.data, second.data]);
  const app1Body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(app1Body.length + 2);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
    len,
    app1Body,
    Buffer.from([0xff, 0xd9]),
  ]);
}

const SONY_NRT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<NonRealTimeMeta xmlns="urn:schemas-professionalDisc:nonRealTimeMeta:ver.2.00" lastUpdate="2026-11-03T00:30:12+02:00">
<Duration value="300"/>
<CreationDate value="2026-11-03T00:30:12+02:00"/>
<Device manufacturer="Sony" modelName="ILCE-7M4" serialNo="1234567"/>
</NonRealTimeMeta>
`;

const SAMPLES = fileURLToPath(new URL('../../../../fixtures/samples', import.meta.url));

function project(): ProjectSettings {
  return {
    projectId: '00000000-0000-4000-8000-000000000001' as ProjectId,
    template: 'trip',
    name: 'Test',
    monthLabel: null,
    startDate: '2026-08-07',
    endDate: '2026-08-10',
    zones: [{ zone: 'Europe/Bucharest', fromUtc: null }],
    cameraClocks: [],
    dayCutoff: '04:00',
    renameFiles: true,
    dayNightSplit: { enabled: false, eveningOffsetMinutes: 60 },
    requiredCopies: 2,
  };
}

async function fingerprint(file: string): Promise<{ hash: string; mtimeMs: number; size: number }> {
  const [buf, st] = await Promise.all([fs.readFile(file), fs.stat(file)]);
  return {
    hash: createHash('sha256').update(buf).digest('hex'),
    mtimeMs: st.mtimeMs,
    size: st.size,
  };
}

describe('MetadataReader (ExifTool)', () => {
  let dir: string;
  let reader: MetadataReader;
  beforeAll(async () => {
    dir = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-meta-'));
    reader = new MetadataReader({ maxProcs: 2 });
  });
  afterAll(async () => {
    await reader.end();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('options keep values raw (no zone inference) and the args never write', () => {
    expect(EXIFTOOL_OPTIONS).toMatchObject({
      maxProcs: 4,
      defaultVideosToUTC: false,
      backfillTimezones: false,
      inferTimezoneFromDatestamps: false,
      useMWG: false,
      keepUTCTime: true,
      readArgs: [],
      writeArgs: [],
    });
    expect(READ_ARGS).toEqual(
      expect.arrayContaining(['-charset', 'filename=utf8', '-G1', '-a', '-s']),
    );
    const forbidden = [
      '-overwrite_original',
      '-o',
      '-w',
      '-W',
      '-tagsFromFile',
      '-fast',
      '-fast2',
      '-api QuickTimeUTC',
    ];
    for (const f of forbidden) expect(READ_ARGS).not.toContain(f);
    expect(READ_ARGS.join(' ')).not.toMatch(/QuickTimeUTC|overwrite|=$/);
  });

  it('reads EXIF from a synthetic JPEG with a non-ASCII path, raw and unchanged', async () => {
    const file = nodePath.join(dir, 'Brașov țânțar.jpg');
    await fs.writeFile(
      file,
      exifJpeg(
        [
          { tag: 0x010f, ascii: 'SONY' },
          { tag: 0x0110, ascii: 'ILCE-7M4' },
        ],
        [
          { tag: 0x9003, ascii: '2026:08:08 10:19:17' },
          { tag: 0x9011, ascii: '+03:00' },
          { tag: 0x9291, ascii: '05' },
          { tag: 0xa431, ascii: '0123456' },
        ],
      ),
    );
    const before = await fingerprint(file);
    const [rec] = await reader.readMetadata([file]);
    if (rec === undefined) expect.unreachable();
    expect(rec).toMatchObject({
      path: file,
      make: 'SONY',
      model: 'ILCE-7M4',
      bodySerial: '0123456',
      dateTimeOriginal: '2026:08:08 10:19:17',
      offsetTimeOriginal: '+03:00',
      subSecTimeOriginal: '05',
      isVideo: false,
      fileType: 'JPEG',
      error: null,
    });
    expect(rec.fileMtimeMs).toBeTypeOf('number');
    expect(await fingerprint(file)).toEqual(before);
    const r = resolveCaptureTime(rec, profileFor(rec), null, project());
    expect(r.utc).toBe('2026-08-08T07:19:17.050Z');
  });

  it('reads a Sony NRT XML sidecar (C0001M01.XML)', async () => {
    const file = nodePath.join(dir, 'C0001M01.XML');
    await fs.writeFile(file, SONY_NRT_XML);
    const [rec] = await reader.readMetadata([file]);
    expect(rec).toMatchObject({
      make: 'Sony',
      model: 'ILCE-7M4',
      bodySerial: '1234567',
      xmlCreationDate: '2026:11:03 00:30:12+02:00',
    });
  });

  it('a missing file yields an error record, not a rejection; order is preserved', async () => {
    const ok = nodePath.join(dir, 'C0001M01.XML');
    const recs = await reader.readMetadata([nodePath.join(dir, 'missing.ARW'), ok]);
    expect(recs).toHaveLength(2);
    expect(recs[0]?.error).toMatch(/not found|No such file/i);
    expect(recs[1]?.path).toBe(ok);
  });

  it('extractPreview refuses to write next to the source', async () => {
    const src = nodePath.join(dir, 'src', 'DSC0001.ARW');
    await expect(
      reader.extractPreview(src, nodePath.join(dir, 'src', 'thumb.jpg')),
    ).rejects.toMatchObject({
      code: 'SOURCE_WRITE_FORBIDDEN',
    });
  });

  it('extractPreview returns null when there is no embedded image', async () => {
    const file = nodePath.join(dir, 'card', 'C0002M01.XML');
    await fs.mkdir(nodePath.dirname(file), { recursive: true });
    await fs.writeFile(file, SONY_NRT_XML);
    const out = nodePath.join(dir, 'thumbs', 'none.jpg');
    // also guarded: a subfolder of the source folder is still "next to the source"
    await expect(
      reader.extractPreview(file, nodePath.join(dir, 'card', 'sub', 'x.jpg')),
    ).rejects.toMatchObject({
      code: 'SOURCE_WRITE_FORBIDDEN',
    });
    expect(await reader.extractPreview(file, out)).toBeNull();
    expect(existsSync(out)).toBe(false);
  });
});

describe.skipIf(!existsSync(SAMPLES))('real A6400 samples (read-only)', () => {
  let reader: MetadataReader;
  let out: string;
  beforeAll(async () => {
    reader = new MetadataReader();
    out = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-meta-real-'));
  });
  afterAll(async () => {
    await reader.end();
    await fs.rm(out, { recursive: true, force: true });
  });

  it('reads 5 ARWs, resolves time, extracts a preview, and leaves the samples untouched', async () => {
    const names = (await fs.readdir(SAMPLES))
      .filter((n) => n.toUpperCase().endsWith('.ARW'))
      .sort()
      .slice(0, 5);
    expect(names).toHaveLength(5);
    const files = names.map((n) => nodePath.join(SAMPLES, n));
    const before = await Promise.all(files.map(async (f) => fs.stat(f)));

    const recs = await reader.readMetadata(files);
    for (const rec of recs) {
      expect(rec).toMatchObject({
        make: 'SONY',
        model: 'ILCE-6400',
        bodySerial: '9dfe0000d20d',
        isVideo: false,
        error: null,
      });
      expect(rec.dateTimeOriginal).toMatch(/^2026:08:08 \d{2}:\d{2}:\d{2}$/);
      expect(rec.offsetTimeOriginal).toBe('+01:00');
      expect(rec.subSecTimeOriginal).toBeNull();
      expect(rec.width).toBe(6048);
      const t = resolveCaptureTime(rec, profileFor(rec), null, project());
      expect(t).toMatchObject({
        source: 'exif-offset',
        confidence: 'high',
        cameraKey: 'SONY|ILCE-6400|9DFE0000D20D',
      });
      expect(dayFor(t.utc ?? '', project()).label).toBe('Day 02 - 08.08.2026');
    }

    const thumb = nodePath.join(out, 'preview.jpg');
    expect(await reader.extractPreview(files[0] ?? '', thumb)).toBe('PreviewImage');
    const jpg = await fs.readFile(thumb);
    expect(jpg.subarray(0, 2).toString('hex')).toBe('ffd8');
    expect(jpg.length).toBeGreaterThan(100_000);

    const after = await Promise.all(files.map(async (f) => fs.stat(f)));
    after.forEach((st, i) => {
      expect(st.mtimeMs).toBe(before[i]?.mtimeMs);
      expect(st.size).toBe(before[i]?.size);
    });
    expect((await fs.readdir(SAMPLES)).length).toBeGreaterThanOrEqual(5);
  }, 60_000);
});
