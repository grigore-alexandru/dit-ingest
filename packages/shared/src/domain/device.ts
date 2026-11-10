export type DeviceKind =
  | 'sd-card'
  | 'ssd'
  | 'hdd'
  | 'internal-laptop'
  | 'internal-desktop'
  | 'network'
  | 'disk-image'
  | 'unknown';
export type FsType =
  'exfat' | 'fat32' | 'fat16' | 'apfs' | 'hfs+' | 'ntfs' | 'refs' | 'smb' | 'afp' | 'nfs' | 'other';
export interface VolumeInfo {
  volumeKey: string; // OS-session key: macOS DeviceIdentifier (disk4s1) / Windows volume GUID path
  mountPath: string; // temporary; never used as identity
  label: string | null;
  fsType: FsType;
  fsTypeRaw: string;
  volumeUuid: string | null; // macOS VolumeUUID / Windows volume GUID
  volumeSerial: string | null; // FAT/exFAT serial as 8 hex chars when obtainable
  capacityBytes: number;
  freeBytes: number;
  readOnly: boolean;
  removable: boolean;
  internal: boolean;
  kind: DeviceKind;
  physicalDiskKey: string | null; // stable key of the physical disk (same value => same physical drive)
  busProtocol: string | null;
  isDiskImage: boolean;
  isNetwork: boolean;
}
