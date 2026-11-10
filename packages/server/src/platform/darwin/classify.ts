import type { DeviceKind, VolumeInfo } from '@dit/shared';
import { networkServer, normalizeFsType } from '../common.js';
import type { MachineKind } from '../types.js';
import { networkShareKey, type MacDiskInfo, type MountEntry } from './diskutil-parse.js';

/**
 * Whole-disk ids that physically back a volume: the parent whole disk, or — for an APFS container —
 * the whole disks of its physical stores (research §1.8). `info` returns `diskutil info` of an id.
 */
export function physicalStoreIds(volume: MacDiskInfo, parentWhole: MacDiskInfo): string[] {
  const stores = parentWhole.APFSPhysicalStores ?? volume.APFSPhysicalStores;
  if (stores === undefined || stores.length === 0) return [parentWhole.DeviceIdentifier];
  return stores.map((s) => s.APFSPhysicalStore);
}

/** Icon/role classification on the physical whole disk (research §1.6 "Icon classification"). */
export function classifyMacDisk(
  physical: MacDiskInfo,
  volume: MacDiskInfo,
  machine: MachineKind,
): DeviceKind {
  const bus = physical.BusProtocol ?? volume.BusProtocol;
  if (bus === 'Disk Image') return 'disk-image';
  if (bus === 'Secure Digital' || physical.RemovableMedia === true) return 'sd-card';
  if (physical.Internal === true)
    return machine === 'laptop' ? 'internal-laptop' : 'internal-desktop';
  if (physical.SolidState === true) return 'ssd';
  if (physical.SolidState === false) return 'hdd';
  return 'unknown';
}

export interface MacVolumeParts {
  volume: MacDiskInfo;
  /** The physical whole disk (after APFS physical-store resolution). */
  physical: MacDiskInfo;
  physicalDiskKey: string | null;
  /** From `fs.statfs` (bavail × bsize); null when statfs failed. */
  statfsFreeBytes: number | null;
  machine: MachineKind;
}

export function buildMacVolumeInfo(p: MacVolumeParts): VolumeInfo {
  const { volume, physical } = p;
  const kind = classifyMacDisk(physical, volume, p.machine);
  const fsTypeRaw = volume.FilesystemType ?? '';
  const label =
    volume.VolumeName !== undefined && volume.VolumeName !== '' ? volume.VolumeName : null;
  return {
    volumeKey: volume.DeviceIdentifier,
    mountPath: volume.MountPoint ?? '',
    label,
    fsType: normalizeFsType(fsTypeRaw, volume.FilesystemName ?? ''),
    fsTypeRaw,
    volumeUuid: volume.VolumeUUID?.toUpperCase() ?? null,
    volumeSerial: null, // the raw serial needs root on macOS; VolumeUUID is derived from it (research §1.5)
    capacityBytes: volume.Size,
    freeBytes: p.statfsFreeBytes ?? volume.APFSContainerFree ?? volume.FreeSpace ?? 0,
    readOnly: volume.WritableVolume === false || volume.Writable === false,
    removable:
      physical.Ejectable === true ||
      physical.RemovableMedia === true ||
      physical.RemovableMediaOrExternalDevice === true,
    internal: physical.Internal === true,
    kind,
    physicalDiskKey: p.physicalDiskKey,
    busProtocol: physical.BusProtocol ?? volume.BusProtocol ?? null,
    isDiskImage: kind === 'disk-image',
    isNetwork: false,
  };
}

export interface NetworkVolumeStats {
  capacityBytes: number;
  freeBytes: number;
}

/** A network share from `mount` (not visible to diskutil, research §1.7). */
export function buildMacNetworkVolumeInfo(
  m: MountEntry,
  stats: NetworkVolumeStats | null,
): VolumeInfo {
  const share = networkShareKey(m.device);
  const name = m.mountPoint.replace(/^\/Volumes\//, '');
  return {
    volumeKey: `net:${share}`,
    mountPath: m.mountPoint,
    label: name === '' ? null : name,
    fsType: normalizeFsType(m.fsType),
    fsTypeRaw: m.fsType,
    volumeUuid: null,
    volumeSerial: null,
    capacityBytes: stats?.capacityBytes ?? 0,
    freeBytes: stats?.freeBytes ?? 0,
    readOnly: m.flags.includes('read-only') || m.flags.includes('rdonly'),
    removable: true,
    internal: false,
    kind: 'network',
    // Keyed by server: two shares of one server may sit on the same disks (conservative, research §5.1).
    physicalDiskKey: `net:${networkServer(share)}`,
    busProtocol: null,
    isDiskImage: false,
    isNetwork: true,
  };
}

/** Laptop when hw.model names a MacBook, or when pmset reports an internal battery (Apple Silicon models are "MacNN,M"). */
export function macMachineKind(hwModel: string, pmsetBatt: string): MachineKind {
  if (/macbook/i.test(hwModel)) return 'laptop';
  return /InternalBattery/i.test(pmsetBatt) ? 'laptop' : 'desktop';
}
