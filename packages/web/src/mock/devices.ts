import type {
  CardId,
  Category,
  Destination,
  DriveId,
  ExcludeReason,
  FileRole,
  IsoUtc,
  Source,
  TimeConfidence,
  TimeSource,
  VolumeInfo,
} from '@dit/shared';
import { mockUuid, rng } from './rng.js';

export const GB = 1e9;
export const TB = 1e12;

export const DRIVE_T7 = mockUuid('drive-t7') as DriveId;
export const DRIVE_LACIE = mockUuid('drive-lacie') as DriveId;
export const DRIVE_RAID = mockUuid('drive-raid') as DriveId;

function volume(
  v: Partial<VolumeInfo> &
    Pick<VolumeInfo, 'volumeKey' | 'label' | 'kind' | 'capacityBytes' | 'freeBytes'>,
): VolumeInfo {
  return {
    mountPath: `/Volumes/${v.label ?? 'Untitled'}`,
    fsType: 'exfat',
    fsTypeRaw: 'exfat',
    volumeUuid: mockUuid(`vol-${v.volumeKey}`).toUpperCase(),
    volumeSerial: null,
    readOnly: false,
    removable: true,
    internal: false,
    physicalDiskKey: `phys-${v.volumeKey}`,
    busProtocol: 'USB',
    isDiskImage: false,
    isNetwork: false,
    ...v,
  };
}

/** One file on a mock source; times are what the engine would derive (UTC). */
export interface CatalogFile {
  key: string;
  sourcePath: string;
  name: string;
  size: number;
  category: Category;
  role: FileRole;
  cameraKey: string;
  /** Camera wall clock as written in the file (ms, interpreted as UTC digits). */
  cameraClockMs: number | null;
  timeSource: TimeSource;
  confidence: TimeConfidence;
  groupKey: string;
  exclude: { reason: ExcludeReason; detail: string } | null;
}

export interface MockSourceDef {
  source: Source;
  catalog: CatalogFile[];
  /** Simulated sequential read speed (bytes/s). */
  readSpeed: number;
}

const utc = (s: string) => Date.parse(`${s}Z`);

function sonyCatalog(): CatalogFile[] {
  const r = rng(7);
  const out: CatalogFile[] = [];
  let photo = 1840;
  let clip = 212;
  // Camera clock left on Romanian time (+02:00) in Lisbon (+00:00).
  const days: [string, number, number][] = [
    ['2026-11-03', 3, 1], // airport, before the project start → inbox (Day 00 suggestion)
    ['2026-11-04', 26, 5],
    ['2026-11-05', 31, 6],
    ['2026-11-06', 22, 4],
    ['2026-11-07', 28, 7],
    ['2026-11-08', 18, 3],
  ];
  for (const [day, photos, clips] of days) {
    let t = utc(`${day}T09:10:00`) + 2 * 3600_000 + Math.floor(r() * 3600_000);
    for (let i = 0; i < photos; i++) {
      t += Math.floor(60_000 + r() * 900_000);
      const base = `DSC0${String(photo++)}`;
      const group = `sony-${base}`;
      out.push(file(`DCIM/100MSDCF/${base}.ARW`, 22e6 + r() * 6e6, 'photo', 'primary', group, t));
      out.push(file(`DCIM/100MSDCF/${base}.JPG`, 7e6 + r() * 4e6, 'photo', 'primary', group, t));
    }
    for (let i = 0; i < clips; i++) {
      t += Math.floor(300_000 + r() * 1800_000);
      const base = `C0${String(clip++)}`;
      const group = `sony-${base}`;
      out.push(
        file(`PRIVATE/M4ROOT/CLIP/${base}.MP4`, 180e6 + r() * 1.6e9, 'video', 'primary', group, t),
      );
      out.push(
        file(`PRIVATE/M4ROOT/CLIP/${base}M01.XML`, 2400 + r() * 400, 'video', 'sidecar', group, t),
      );
      out.push({
        ...file(`PRIVATE/M4ROOT/SUB/${base}S03.MP4`, 18e6 + r() * 40e6, 'video', 'proxy', group, t),
        exclude: { reason: 'proxy', detail: 'Sony sub-clip proxy (S03)' },
      });
    }
  }
  out.push({
    ...file('PRIVATE/M4ROOT/MEDIAPRO.XML', 48_000, 'other', 'system', 'sony-sys', null),
    exclude: { reason: 'system', detail: 'Sony card index' },
  });
  out.push({
    ...file('AVF_INFO/AVIN0001.BNP', 1024, 'other', 'system', 'sony-sys', null),
    exclude: { reason: 'system', detail: 'Sony AVCHD index' },
  });
  return out;

  function file(
    sourcePath: string,
    size: number,
    category: Category,
    role: FileRole,
    groupKey: string,
    t: number | null,
  ): CatalogFile {
    const name = sourcePath.split('/').pop() ?? sourcePath;
    const isVideo = category === 'video';
    return {
      key: `sony:${sourcePath}`,
      sourcePath,
      name,
      size: Math.round(size),
      category,
      role,
      cameraKey: 'sony-a6400-3471',
      cameraClockMs: t,
      timeSource: isVideo ? 'sidecar' : 'exif-camera-offset',
      confidence: isVideo ? 'high' : 'medium',
      groupKey,
      exclude: null,
    };
  }
}

function goproCatalog(): CatalogFile[] {
  const r = rng(12);
  const out: CatalogFile[] = [];
  let n = 123;
  const add = (t: number | null, conf: TimeConfidence) => {
    const id = String(n++).padStart(4, '0');
    const group = `gopro-${id}`;
    const base = {
      cameraKey: 'gopro-hero12-c34',
      timeSource: 'video-local' as const,
      confidence: conf,
      groupKey: group,
    };
    const size = 1.2e9 + r() * 2.8e9;
    out.push({
      ...base,
      key: `gopro:GX01${id}.MP4`,
      sourcePath: `DCIM/100GOPRO/GX01${id}.MP4`,
      name: `GX01${id}.MP4`,
      size: Math.round(size),
      category: 'video',
      role: 'primary',
      cameraClockMs: t,
      exclude: null,
    });
    out.push({
      ...base,
      key: `gopro:GL01${id}.LRV`,
      sourcePath: `DCIM/100GOPRO/GL01${id}.LRV`,
      name: `GL01${id}.LRV`,
      size: Math.round(size / 9),
      category: 'video',
      role: 'proxy',
      cameraClockMs: t,
      exclude: { reason: 'proxy', detail: 'GoPro low-resolution proxy (.LRV)' },
    });
    out.push({
      ...base,
      key: `gopro:GX01${id}.THM`,
      sourcePath: `DCIM/100GOPRO/GX01${id}.THM`,
      name: `GX01${id}.THM`,
      size: 9_000,
      category: 'other',
      role: 'thumbnail',
      cameraClockMs: t,
      exclude: { reason: 'thumbnail', detail: 'GoPro thumbnail (.THM)' },
    });
  };
  for (const day of ['2026-11-05', '2026-11-06', '2026-11-07']) {
    let t = utc(`${day}T10:30:00`);
    for (let i = 0; i < 4; i++) {
      t += Math.floor(1800_000 + r() * 5400_000);
      add(t, 'medium');
    }
  }
  // Clock reset after a battery swap: implausible date → inbox (no usable time).
  add(utc('2000-01-01T00:12:40'), 'none');
  add(utc('2000-01-01T00:31:05'), 'none');
  return out;
}

function djiCatalog(): CatalogFile[] {
  const r = rng(3);
  const out: CatalogFile[] = [];
  let t = utc('2026-11-06T17:05:00');
  for (let i = 1; i <= 8; i++) {
    t += Math.floor(240_000 + r() * 900_000);
    const id = String(i).padStart(4, '0');
    const base = {
      cameraKey: 'dji-fc8482',
      timeSource: 'gps' as const,
      confidence: 'high' as const,
      groupKey: `dji-${id}`,
      cameraClockMs: t,
    };
    const size = 600e6 + r() * 1.4e9;
    out.push({
      ...base,
      key: `dji:DJI_${id}.MP4`,
      sourcePath: `DJI_${id}.MP4`,
      name: `DJI_${id}.MP4`,
      size: Math.round(size),
      category: 'video',
      role: 'primary',
      exclude: null,
    });
    out.push({
      ...base,
      key: `dji:DJI_${id}.SRT`,
      sourcePath: `DJI_${id}.SRT`,
      name: `DJI_${id}.SRT`,
      size: 40_000,
      category: 'video',
      role: 'sidecar',
      exclude: null,
    });
    out.push({
      ...base,
      key: `dji:DJI_${id}.LRF`,
      sourcePath: `DJI_${id}.LRF`,
      name: `DJI_${id}.LRF`,
      size: Math.round(size / 10),
      category: 'video',
      role: 'proxy',
      exclude: { reason: 'proxy', detail: 'DJI low-resolution proxy (.LRF)' },
    });
  }
  return out;
}

function summarize(catalog: CatalogFile[]): Source['scan'] {
  const cats = new Map<Category, { files: number; bytes: number }>();
  for (const f of catalog) {
    const c = cats.get(f.category) ?? { files: 0, bytes: 0 };
    c.files += 1;
    c.bytes += f.size;
    cats.set(f.category, c);
  }
  const exts = new Map<string, { ext: string; category: Category; files: number; bytes: number }>();
  for (const f of catalog) {
    const ext = (/\.([^./]+)$/.exec(f.name)?.[1] ?? '').toUpperCase();
    const e = exts.get(`${ext}|${f.category}`) ?? { ext, category: f.category, files: 0, bytes: 0 };
    e.files += 1;
    e.bytes += f.size;
    exts.set(`${ext}|${f.category}`, e);
  }
  const times = catalog
    .map((f) => f.cameraClockMs)
    .filter((t): t is number => t !== null && t > utc('2010-01-01T00:00:00'));
  const local = (ms: number) => new Date(ms).toISOString().slice(0, 19);
  return {
    state: 'scanned',
    fileCount: catalog.length,
    totalBytes: catalog.reduce((s, f) => s + f.size, 0),
    cameras: [],
    byCategory: [...cats].map(([category, v]) => ({ category, ...v })),
    byExtension: [...exts.values()].sort((a, b) => b.bytes - a.bytes),
    firstCaptureLocal: times.length ? local(Math.min(...times)) : null,
    lastCaptureLocal: times.length ? local(Math.max(...times)) : null,
    scannedAt: '2026-11-09T08:41:12.000Z' as IsoUtc,
    error: null,
  };
}

function makeSource(
  def: Omit<Source, 'scan'> & { cameras: string[] },
  catalog: CatalogFile[],
  readSpeed: number,
): MockSourceDef {
  const { cameras, ...rest } = def;
  return { source: { ...rest, scan: { ...summarize(catalog), cameras } }, catalog, readSpeed };
}

export function mockSources(): MockSourceDef[] {
  return [
    makeSource(
      {
        volume: volume({
          volumeKey: 'disk4s1',
          label: 'Untitled',
          kind: 'sd-card',
          capacityBytes: 128 * GB,
          freeBytes: 31 * GB,
          volumeSerial: '5A1C-2E07',
        }),
        sourceKind: 'card',
        folderPath: null,
        card: {
          cardId: mockUuid('card-07') as CardId,
          generation: 2,
          recognition: 'same-new-files',
          shortLabel: 'CARD-07',
          health: 'single-copy',
        },
        readerName: 'SanDisk Extreme PRO SD UHS-II',
        cameras: ['Sony A6400'],
      },
      sonyCatalog(),
      265e6,
    ),
    makeSource(
      {
        volume: volume({
          volumeKey: 'disk5s1',
          label: 'GOPRO',
          kind: 'sd-card',
          capacityBytes: 64 * GB,
          freeBytes: 19 * GB,
          volumeSerial: '33E1-90AB',
        }),
        sourceKind: 'card',
        folderPath: null,
        card: {
          cardId: mockUuid('card-12') as CardId,
          generation: 1,
          recognition: 'unknown',
          shortLabel: 'CARD-12',
          health: 'incomplete',
        },
        readerName: 'Lexar RW510 microSD',
        cameras: ['GoPro HERO12 Black'],
      },
      goproCatalog(),
      160e6,
    ),
    makeSource(
      {
        volume: volume({
          volumeKey: 'disk3s5',
          label: 'Macintosh HD',
          kind: 'internal-laptop',
          capacityBytes: 1 * TB,
          freeBytes: 212 * GB,
          fsType: 'apfs',
          fsTypeRaw: 'apfs',
          removable: false,
          internal: true,
          busProtocol: 'Apple Fabric',
          mountPath: '/',
        }),
        sourceKind: 'folder',
        folderPath: '/Users/dit/Downloads/Mini 4 Pro export',
        card: null,
        readerName: null,
        cameras: ['DJI Mini 4 Pro'],
      },
      djiCatalog(),
      900e6,
    ),
  ];
}

export interface MockDestinationDef {
  destination: Destination;
  writeSpeed: number;
  verifySpeed: number;
}

export function mockDestinations(): MockDestinationDef[] {
  const projects = [
    { projectId: mockUuid('project-lisbon') as never, folderName: 'Trip - Lisbon - November 2026' },
  ];
  return [
    {
      destination: {
        volume: volume({
          volumeKey: 'disk6s2',
          label: 'T7 Shield',
          kind: 'ssd',
          capacityBytes: 2 * TB,
          freeBytes: 1.12 * TB,
        }),
        driveId: DRIVE_T7,
        name: 'T7 Shield 2TB',
        connected: true,
        warnings: [],
        projects,
        lastSeenAt: '2026-11-09T08:40:00.000Z' as IsoUtc,
      },
      writeSpeed: 820e6,
      verifySpeed: 950e6,
    },
    {
      destination: {
        volume: volume({
          volumeKey: 'disk7s2',
          label: 'LaCie',
          kind: 'hdd',
          capacityBytes: 4 * TB,
          freeBytes: 2.71 * TB,
        }),
        driveId: DRIVE_LACIE,
        name: 'LaCie Rugged 4TB',
        connected: true,
        warnings: [],
        projects,
        lastSeenAt: '2026-11-09T08:40:00.000Z' as IsoUtc,
      },
      writeSpeed: 145e6,
      verifySpeed: 155e6,
    },
    {
      destination: {
        volume: null,
        driveId: DRIVE_RAID,
        name: 'Studio RAID 16TB',
        connected: false,
        warnings: ['Not connected — known from the registry'],
        projects,
        lastSeenAt: '2026-10-29T17:12:00.000Z' as IsoUtc,
      },
      writeSpeed: 400e6,
      verifySpeed: 450e6,
    },
  ];
}
