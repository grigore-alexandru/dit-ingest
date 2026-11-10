import type { DeviceKind, VolumeInfo } from '@dit/shared';
import { z } from 'zod';
import { DitError } from '../../errors/index.js';
import { formatVolumeSerial, macFatVolumeUuid, networkServer, normalizeFsType } from '../common.js';
import type { MachineKind } from '../types.js';

// Pure parsing + classification of the PowerShell inventory (scripts.ts → INVENTORY_SCRIPT).
// Field meanings: docs/research/drive-apis.md §3. CIM enums may arrive as numbers or names.

const cimEnum = z.union([z.number(), z.string()]);
const nullableString = z.string().nullable().optional();
const flag = z.boolean().nullable().optional();
const num = z.number().nullable().optional();

const volumeSchema = z.object({
  path: z.string(),
  driveLetter: nullableString,
  label: nullableString,
  fileSystem: nullableString,
  driveType: cimEnum.nullable().optional(),
  size: num,
  sizeRemaining: num,
  serialNumber: num,
});
const partitionSchema = z.object({
  diskNumber: z.number(),
  partitionNumber: z.number().optional(),
  accessPaths: z
    .array(z.string().nullable())
    .nullable()
    .optional()
    .transform((a) => (a ?? []).filter((s): s is string => typeof s === 'string')),
  isSystem: flag,
  isBoot: flag,
  isReadOnly: flag,
});
const diskSchema = z.object({
  number: z.number(),
  busType: cimEnum.nullable().optional(),
  friendlyName: nullableString,
  uniqueId: nullableString,
  isSystem: flag,
  isBoot: flag,
  isReadOnly: flag,
  size: num,
  operationalStatus: z
    .union([cimEnum, z.array(cimEnum)])
    .nullable()
    .optional(),
});
const physicalDiskSchema = z.object({
  deviceId: z.union([z.string(), z.number()]),
  mediaType: cimEnum.nullable().optional(),
  busType: cimEnum.nullable().optional(),
  spindleSpeed: num,
});
const networkDriveSchema = z.object({
  deviceId: z.string(),
  providerName: nullableString,
  volumeName: nullableString,
  fileSystem: nullableString,
  size: num,
  freeSpace: num,
});
const inventorySchema = z.object({
  volumes: z.array(volumeSchema),
  partitions: z.array(partitionSchema),
  disks: z.array(diskSchema),
  physicalDisks: z.array(physicalDiskSchema),
  networkDrives: z.array(networkDriveSchema).optional(),
});

export type WinInventory = z.infer<typeof inventorySchema>;
type WinVolume = z.infer<typeof volumeSchema>;
type WinPartition = z.infer<typeof partitionSchema>;
type WinDisk = z.infer<typeof diskSchema>;
type WinPhysicalDisk = z.infer<typeof physicalDiskSchema>;

export function parseWinInventory(json: string): WinInventory {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (cause) {
    throw new DitError('INTERNAL', 'Cannot parse the Windows volume inventory', {}, { cause });
  }
  const r = inventorySchema.safeParse(raw);
  if (!r.success) {
    throw new DitError('INTERNAL', 'Unexpected Windows volume inventory', {
      issues: r.error.issues.slice(0, 5),
    });
  }
  return r.data;
}

// ---- enum normalization (MSFT_Disk / MSFT_PhysicalDisk / MSFT_Volume docs, research §3.2–§3.5) ----

export const BUS_TYPE_NAMES: readonly string[] = [
  'Unknown',
  'SCSI',
  'ATAPI',
  'ATA',
  '1394',
  'SSA',
  'Fibre Channel',
  'USB',
  'RAID',
  'iSCSI',
  'SAS',
  'SATA',
  'SD',
  'MMC',
  'Virtual',
  'File Backed Virtual',
  'Storage Spaces',
  'NVMe',
];
const DRIVE_TYPE_NAMES = [
  'Unknown',
  'Invalid Root Path',
  'Removable',
  'Fixed',
  'Remote',
  'CD-ROM',
  'RAM Disk',
];
const MEDIA_TYPE_BY_NAME: Record<string, number> = { unspecified: 0, hdd: 3, ssd: 4, scm: 5 };
const OPERATIONAL_STATUS_BY_NAME: Record<string, number> = {
  'no media': 0xd012,
  offline: 0xd013,
  ok: 2,
  online: 0xd010,
};

function fromTable(v: number | string | null | undefined, names: readonly string[]): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number') return v;
  if (/^\d+$/.test(v)) return Number(v);
  const i = names.findIndex((n) => n.toLowerCase() === v.trim().toLowerCase());
  return i < 0 ? 0 : i;
}
export const busTypeCode = (v: number | string | null | undefined): number =>
  fromTable(v, BUS_TYPE_NAMES);
export const driveTypeCode = (v: number | string | null | undefined): number =>
  fromTable(v, DRIVE_TYPE_NAMES);
export function mediaTypeCode(v: number | string | null | undefined): number {
  if (typeof v === 'string' && !/^\d+$/.test(v))
    return MEDIA_TYPE_BY_NAME[v.trim().toLowerCase()] ?? 0;
  return fromTable(v, []);
}
function operationalCodes(v: WinDisk['operationalStatus']): number[] {
  const list = v === null || v === undefined ? [] : Array.isArray(v) ? v : [v];
  return list.map((s) =>
    typeof s === 'number'
      ? s
      : /^\d+$/.test(s)
        ? Number(s)
        : (OPERATIONAL_STATUS_BY_NAME[s.trim().toLowerCase()] ?? 0),
  );
}

const BUS_FILE_BACKED = 15;
const BUS_REMOVABLE = new Set([4, 7, 12, 13, BUS_FILE_BACKED]); // 1394, USB, SD, MMC, VHD
const BUS_INTERNAL = new Set([3, 8, 10, 11, 17]); // ATA, RAID, SAS, SATA, NVMe
const DRIVE_REMOVABLE = 2;
const DRIVE_FIXED = 3;
const DRIVE_REMOTE = 4;
const NO_MEDIA = 0xd012;

/** Icon/role classification (research §3.7 "Icon classification (Windows)"). */
export function classifyWinDisk(
  driveType: number,
  disk: WinDisk | undefined,
  phys: WinPhysicalDisk | undefined,
  machine: MachineKind,
): DeviceKind {
  const bus = busTypeCode(disk?.busType ?? phys?.busType);
  if (bus === BUS_FILE_BACKED) return 'disk-image';
  if (driveType === DRIVE_REMOTE) return 'network';
  if (driveType === DRIVE_REMOVABLE || bus === 12 || bus === 13) return 'sd-card';
  if (
    disk?.isSystem === true ||
    disk?.isBoot === true ||
    (driveType === DRIVE_FIXED && BUS_INTERNAL.has(bus))
  ) {
    return machine === 'laptop' ? 'internal-laptop' : 'internal-desktop';
  }
  // Never infer SSD/HDD for cards from MediaType; cards were classified above.
  const media = mediaTypeCode(phys?.mediaType);
  if (media === 4) return 'ssd';
  if (media === 3) return 'hdd';
  if ((phys?.spindleSpeed ?? 0) > 0) return 'hdd';
  return 'unknown';
}

const samePath = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function mountPathOf(vol: WinVolume, part: WinPartition | undefined): string | null {
  const letter = vol.driveLetter?.trim().replace(/:$/, '') ?? '';
  if (letter !== '') return `${letter.toUpperCase()}:\\`;
  const folder = (part?.accessPaths ?? []).find((a) => !a.startsWith('\\\\?\\'));
  return folder ?? null;
}

/** Joins volumes → partitions → disks → physical disks into `VolumeInfo` (research §3.5 join keys). */
export function buildWinVolumes(inv: WinInventory, machine: MachineKind): VolumeInfo[] {
  const out: VolumeInfo[] = [];
  for (const vol of inv.volumes) {
    const fileSystem = vol.fileSystem ?? '';
    if (fileSystem === '') continue; // RAW / unformatted: nothing to read or write
    const part = inv.partitions.find((p) =>
      (p.accessPaths ?? []).some((a) => samePath(a, vol.path)),
    );
    const mountPath = mountPathOf(vol, part);
    if (mountPath === null) continue; // not reachable by a path (recovery, EFI, …)
    const disk =
      part === undefined ? undefined : inv.disks.find((d) => d.number === part.diskNumber);
    if (disk !== undefined && operationalCodes(disk.operationalStatus).includes(NO_MEDIA)) continue;
    const phys =
      disk === undefined
        ? undefined
        : inv.physicalDisks.find((p) => Number(p.deviceId) === disk.number);
    const driveType = driveTypeCode(vol.driveType);
    const bus = busTypeCode(disk?.busType ?? phys?.busType);
    const kind = classifyWinDisk(driveType, disk, phys, machine);
    const fsType = normalizeFsType(fileSystem);
    const serial = vol.serialNumber ?? null;
    const hasSerial = serial !== null && serial !== 0;
    out.push({
      volumeKey: vol.path,
      mountPath,
      label: vol.label !== null && vol.label !== undefined && vol.label !== '' ? vol.label : null,
      fsType,
      fsTypeRaw: fileSystem,
      // Cross-OS card id: the macOS-style UUID is exact for exFAT; FAT needs the boot-sector sector count.
      volumeUuid: hasSerial && fsType === 'exfat' ? macFatVolumeUuid(serial) : null,
      volumeSerial: hasSerial ? formatVolumeSerial(serial) : null,
      capacityBytes: vol.size ?? 0,
      freeBytes: vol.sizeRemaining ?? 0,
      readOnly: part?.isReadOnly === true || disk?.isReadOnly === true,
      removable: driveType === DRIVE_REMOVABLE || BUS_REMOVABLE.has(bus),
      internal: kind === 'internal-laptop' || kind === 'internal-desktop',
      kind,
      // VHDs: the host disk is not resolved here, so the key stays unknown (treated conservatively).
      physicalDiskKey:
        disk === undefined || bus === BUS_FILE_BACKED
          ? null
          : `win:${disk.uniqueId !== null && disk.uniqueId !== undefined && disk.uniqueId !== '' ? disk.uniqueId : `disk${String(disk.number)}`}`,
      busProtocol:
        disk === undefined && phys === undefined ? null : (BUS_TYPE_NAMES[bus] ?? 'Unknown'),
      isDiskImage: kind === 'disk-image',
      isNetwork: false,
    });
  }
  for (const n of inv.networkDrives ?? []) {
    const letter = n.deviceId.replace(/:$/, '').toUpperCase();
    const provider = n.providerName ?? '';
    out.push({
      volumeKey: `net:${provider !== '' ? provider : `${letter}:`}`,
      mountPath: `${letter}:\\`,
      label:
        n.volumeName !== null && n.volumeName !== undefined && n.volumeName !== ''
          ? n.volumeName
          : null,
      fsType: normalizeFsType(n.fileSystem ?? 'smb'),
      fsTypeRaw: n.fileSystem ?? '',
      volumeUuid: null,
      volumeSerial: null,
      capacityBytes: n.size ?? 0,
      freeBytes: n.freeSpace ?? 0,
      readOnly: false,
      removable: true,
      internal: false,
      kind: 'network',
      physicalDiskKey: provider !== '' ? `net:${networkServer(provider)}` : null,
      busProtocol: null,
      isDiskImage: false,
      isNetwork: true,
    });
  }
  return out.sort((a, b) => (a.mountPath < b.mountPath ? -1 : a.mountPath > b.mountPath ? 1 : 0));
}

const LAPTOP_CHASSIS = new Set([8, 9, 10, 11, 14, 30, 31, 32]);
const DESKTOP_CHASSIS = new Set([3, 4, 5, 6, 7, 13, 15, 16, 17, 23, 24, 35, 36]);

/** Win32_SystemEnclosure.ChassisTypes, then Win32_Battery presence (research §3.7). */
export function winMachineKind(json: string): MachineKind {
  const parsed = z
    .object({
      chassis: z
        .union([z.number(), z.array(z.number())])
        .nullable()
        .optional(),
      batteries: z.number().optional(),
    })
    .safeParse(JSON.parse(json));
  if (!parsed.success) return 'desktop';
  const c = parsed.data.chassis;
  const chassis = c === null || c === undefined ? [] : Array.isArray(c) ? c : [c];
  if (chassis.some((t) => LAPTOP_CHASSIS.has(t))) return 'laptop';
  if (chassis.some((t) => DESKTOP_CHASSIS.has(t))) return 'desktop';
  return (parsed.data.batteries ?? 0) > 0 ? 'laptop' : 'desktop';
}

const ejectResultSchema = z.object({
  ok: z.boolean(),
  stage: z.string().optional(),
  cr: z.number().optional(),
  vetoType: z.number().optional(),
  vetoName: z.string().nullable().optional(),
});

// PNP_VETO_TYPE (cfg.h)
const VETO_NAMES: Record<number, string> = {
  0: 'Unknown',
  1: 'LegacyDevice',
  2: 'PendingClose',
  3: 'WindowsApp',
  4: 'WindowsService',
  5: 'OutstandingOpen',
  6: 'Device',
  7: 'Driver',
  8: 'IllegalDeviceRequest',
  9: 'InsufficientPower',
  10: 'NonDisableable',
  11: 'LegacyDriver',
  12: 'InsufficientRights',
  13: 'AlreadyRemoved',
};
const CR_REMOVE_VETOED = 0x17;

/** Interprets the eject script's JSON line; throws a typed error unless the OS confirmed the eject. */
export function parseWinEjectResult(
  json: string,
  volume: Pick<VolumeInfo, 'volumeKey' | 'label' | 'mountPath'>,
): void {
  const r = ejectResultSchema.safeParse(JSON.parse(json));
  if (!r.success)
    throw new DitError('INTERNAL', 'Unexpected eject helper output', { output: json });
  const res = r.data;
  if (res.ok) return;
  const name = volume.label ?? volume.mountPath;
  if (res.stage === 'partition' || res.stage === 'diskdrive') {
    throw new DitError('NOT_FOUND', `Cannot find the device of ${name}`, {
      volumeKey: volume.volumeKey,
      stage: res.stage,
    });
  }
  const vetoType = res.vetoType ?? 0;
  if (vetoType > 0 || res.cr === CR_REMOVE_VETOED) {
    throw new DitError(
      'LOCKED',
      `Eject of ${name} was refused by Windows (${VETO_NAMES[vetoType] ?? 'veto'})`,
      {
        volumeKey: volume.volumeKey,
        vetoType,
        vetoReason: VETO_NAMES[vetoType] ?? null,
        vetoName: res.vetoName ?? null,
        cr: res.cr ?? null,
      },
    );
  }
  throw new DitError('INTERNAL', `Eject of ${name} failed`, {
    volumeKey: volume.volumeKey,
    stage: res.stage ?? null,
    cr: res.cr ?? null,
  });
}
