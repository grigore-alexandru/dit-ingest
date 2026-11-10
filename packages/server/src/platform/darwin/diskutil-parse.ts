import { parse as parsePlistXml } from 'plist';
import { z } from 'zod';
import { DitError } from '../../errors/index.js';

// Pure parsers for `diskutil list -plist`, `diskutil info -plist`, `hdiutil info -plist` and `mount`.
// Field meanings: docs/research/drive-apis.md §1.2–§1.8. Only the keys the app uses are validated;
// unknown keys pass through untouched.

const listPartition = z
  .object({
    DeviceIdentifier: z.string(),
    Content: z.string().optional(),
    Size: z.number(),
    DiskUUID: z.string().optional(),
    VolumeName: z.string().optional(),
    VolumeUUID: z.string().optional(),
    MountPoint: z.string().optional(),
    OSInternal: z.boolean().optional(),
  })
  .passthrough();

const listWholeDisk = z
  .object({
    DeviceIdentifier: z.string(),
    Content: z.string().optional(),
    Size: z.number(),
    OSInternal: z.boolean().optional(),
    MountPoint: z.string().optional(),
    VolumeName: z.string().optional(),
    Partitions: z.array(listPartition).optional(),
    APFSPhysicalStores: z
      .array(z.object({ DeviceIdentifier: z.string() }).passthrough())
      .optional(),
    APFSVolumes: z.array(listPartition).optional(),
  })
  .passthrough();

const diskutilListSchema = z
  .object({
    AllDisks: z.array(z.string()),
    WholeDisks: z.array(z.string()),
    AllDisksAndPartitions: z.array(listWholeDisk),
  })
  .passthrough();

const diskInfoSchema = z
  .object({
    DeviceIdentifier: z.string(),
    ParentWholeDisk: z.string(),
    WholeDisk: z.boolean(),
    VolumeName: z.string().optional(),
    VolumeUUID: z.string().optional(),
    DiskUUID: z.string().optional(),
    FilesystemType: z.string().optional(),
    FilesystemName: z.string().optional(),
    Content: z.string().optional(),
    Size: z.number(),
    TotalSize: z.number().optional(),
    FreeSpace: z.number().optional(),
    APFSContainerFree: z.number().optional(),
    APFSPhysicalStores: z
      .array(z.object({ APFSPhysicalStore: z.string() }).passthrough())
      .optional(),
    MountPoint: z.string().optional(),
    Removable: z.boolean().optional(),
    RemovableMedia: z.boolean().optional(),
    RemovableMediaOrExternalDevice: z.boolean().optional(),
    Ejectable: z.boolean().optional(),
    Internal: z.boolean().optional(),
    SolidState: z.boolean().optional(),
    BusProtocol: z.string().optional(),
    Writable: z.boolean().optional(),
    WritableVolume: z.boolean().optional(),
    MediaName: z.string().optional(),
    OSInternalMedia: z.boolean().optional(),
  })
  .passthrough();

const hdiutilInfoSchema = z
  .object({
    images: z.array(
      z
        .object({
          'image-path': z.string(),
          'system-entities': z.array(z.object({ 'dev-entry': z.string() }).passthrough()),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export type DiskutilList = z.infer<typeof diskutilListSchema>;
export type MacDiskInfo = z.infer<typeof diskInfoSchema>;

interface ListChild {
  DeviceIdentifier: string;
  MountPoint?: string | undefined;
  VolumeName?: string | undefined;
  OSInternal?: boolean | undefined;
}

/** A volume (partition or APFS volume) as listed by `diskutil list -plist`. */
export interface ListedVolume {
  deviceIdentifier: string;
  parentWholeDisk: string;
  mountPoint: string;
  volumeName: string;
  osInternal: boolean;
}

function parsePlist(xml: string, what: string): unknown {
  // Checked up front: the XML parser logs to the console on a missing root element.
  if (!/<plist[\s>]/.test(xml))
    throw new DitError('INTERNAL', `Cannot parse ${what} plist output`, { what });
  try {
    return parsePlistXml(xml);
  } catch (cause) {
    throw new DitError('INTERNAL', `Cannot parse ${what} plist output`, { what }, { cause });
  }
}

function validate<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw new DitError('INTERNAL', `Unexpected ${what} output`, {
      what,
      issues: r.error.issues.slice(0, 5),
    });
  }
  return r.data;
}

export function parseDiskutilList(xml: string): DiskutilList {
  return validate(diskutilListSchema, parsePlist(xml, 'diskutil list'), 'diskutil list');
}

export function parseDiskutilInfo(xml: string): MacDiskInfo {
  return validate(diskInfoSchema, parsePlist(xml, 'diskutil info'), 'diskutil info');
}

/** Maps `/dev/diskN` → backing image path, from `hdiutil info -plist`. */
export function parseHdiutilImages(xml: string): Map<string, string> {
  const info = validate(hdiutilInfoSchema, parsePlist(xml, 'hdiutil info'), 'hdiutil info');
  const map = new Map<string, string>();
  for (const img of info.images) {
    for (const e of img['system-entities'])
      map.set(e['dev-entry'].replace(/^\/dev\//, ''), img['image-path']);
  }
  return map;
}

/** Every mounted, non-OS-internal volume in a `diskutil list` result (partitions and APFS volumes). */
export function listedVolumes(list: DiskutilList): ListedVolume[] {
  const out: ListedVolume[] = [];
  for (const whole of list.AllDisksAndPartitions) {
    const children: ListChild[] = [...(whole.Partitions ?? []), ...(whole.APFSVolumes ?? [])];
    // A whole disk without a partition map (e.g. some cards) can carry the filesystem itself.
    if (whole.MountPoint !== undefined && whole.MountPoint !== '') children.push(whole);
    for (const p of children) {
      const osInternal = p.OSInternal === true || whole.OSInternal === true;
      if (p.MountPoint === undefined || p.MountPoint === '') continue;
      out.push({
        deviceIdentifier: p.DeviceIdentifier,
        parentWholeDisk: whole.DeviceIdentifier,
        mountPoint: p.MountPoint,
        volumeName: p.VolumeName ?? '',
        osInternal,
      });
    }
  }
  return out;
}

/**
 * Mount points the app shows: removable/external volumes under `/Volumes`, images mounted elsewhere,
 * and the internal Data volume (the writable home of `/Users`, via firmlinks). Hides the sealed system
 * snapshot, Preboot/VM/Update/xART and every other `/System/Volumes/*` mount.
 */
export function isUserVisibleMount(mountPoint: string, osInternal: boolean): boolean {
  if (osInternal || mountPoint === '' || mountPoint === '/') return false;
  if (mountPoint === '/System/Volumes/Data') return true;
  return !mountPoint.startsWith('/System/');
}

/** Stable comparison string of the mounted-volume set, for the reconciliation poll. */
export function listSignature(list: DiskutilList): string {
  return listedVolumes(list)
    .map((v) => `${v.deviceIdentifier}=${v.mountPoint}`)
    .sort()
    .join('\n');
}

export interface MountEntry {
  device: string;
  mountPoint: string;
  fsType: string;
  flags: string[];
  local: boolean;
}

const MOUNT_LINE = /^(.+?) on (.+) \(([^,()]+)(?:, ([^()]*))?\)$/;

/** Parses `/sbin/mount` output (research §1.7). Unparseable lines are skipped. */
export function parseMountOutput(text: string): MountEntry[] {
  const out: MountEntry[] = [];
  for (const line of text.split('\n')) {
    const m = MOUNT_LINE.exec(line.trim());
    if (m === null) continue;
    const [, device = '', mountPoint = '', fsType = '', rest] = m;
    const flags =
      rest === undefined
        ? []
        : rest
            .split(',')
            .map((f) => f.trim())
            .filter((f) => f !== '');
    out.push({ device, mountPoint, fsType, flags, local: flags.includes('local') });
  }
  return out;
}

const NETWORK_FS = new Set(['smbfs', 'afpfs', 'nfs', 'webdav', 'ftp']);
const VIRTUAL_FS = new Set(['devfs', 'autofs', 'nullfs', 'map']);

/** Network shares the user can see (under /Volumes): network fs type, or a mount without `local`. */
export function networkMounts(entries: MountEntry[]): MountEntry[] {
  return entries.filter(
    (e) =>
      e.mountPoint.startsWith('/Volumes/') &&
      !VIRTUAL_FS.has(e.fsType) &&
      (NETWORK_FS.has(e.fsType) || !e.local),
  );
}

/** `//user:pass@server/share` → `//server/share` (credentials never leave this function). */
export function networkShareKey(device: string): string {
  return device.replace(/^(\/\/|[a-z]+:\/\/)?[^@/]*@/i, '$1');
}
