import { createHash } from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import type { FsType, VolumeInfo } from '@dit/shared';

/** Stable, URL-safe volume key of a folder source (`folder-<12 hex>`; never an identity across sessions). */
export function folderSourceKey(absPath: string): string {
  return `folder-${createHash('sha256').update(absPath.normalize('NFC')).digest('hex').slice(0, 12)}`;
}

/** Volume key of a folder destination (the drive id is its identity, G8). */
export function folderDestinationKey(driveId: string): string {
  return `folder-dest-${driveId}`;
}

function isInside(child: string, root: string, fold: boolean): boolean {
  const c = fold ? child.toLowerCase() : child;
  const r = fold ? root.toLowerCase() : root;
  if (c === r) return true;
  const withSep = r.endsWith(nodePath.sep) ? r : r + nodePath.sep;
  return c.startsWith(withSep);
}

/**
 * Volume facts for a folder (folder sources and folder destinations): the containing mounted volume when the
 * platform lists it, otherwise values derived from `statfs`/`stat` (`physicalDiskKey` = device number, so two
 * folders on one disk count as one physical copy, G7).
 */
export function volumeForFolder(
  absPath: string,
  volumeKey: string,
  label: string,
  volumes: readonly VolumeInfo[],
  platform: NodeJS.Platform = process.platform,
): VolumeInfo {
  const fold = platform === 'darwin' || platform === 'win32';
  let real = absPath;
  try {
    real = fs.realpathSync.native(absPath);
  } catch {
    // keep the given path
  }
  const container = [...volumes]
    .filter(
      (v) =>
        v.mountPath !== '' &&
        (isInside(real, v.mountPath, fold) || isInside(absPath, v.mountPath, fold)),
    )
    .sort((a, b) => b.mountPath.length - a.mountPath.length)[0];
  let capacityBytes = 0;
  let freeBytes = 0;
  try {
    const s = fs.statfsSync(absPath);
    capacityBytes = s.blocks * s.bsize;
    freeBytes = s.bavail * s.bsize;
  } catch {
    // unreadable: zeros
  }
  let dev = 'unknown';
  try {
    dev = String(fs.statSync(absPath).dev);
  } catch {
    // ignore
  }
  if (container !== undefined) {
    return {
      ...container,
      volumeKey,
      mountPath: absPath,
      label,
      capacityBytes: capacityBytes || container.capacityBytes,
      freeBytes: capacityBytes > 0 ? freeBytes : container.freeBytes,
      physicalDiskKey: container.physicalDiskKey ?? `dev:${dev}`,
    };
  }
  const fsType: FsType = platform === 'darwin' ? 'apfs' : platform === 'win32' ? 'ntfs' : 'other';
  return {
    volumeKey,
    mountPath: absPath,
    label,
    fsType,
    fsTypeRaw: 'unknown',
    volumeUuid: null,
    volumeSerial: null,
    capacityBytes,
    freeBytes,
    readOnly: false,
    removable: false,
    internal: true,
    kind: 'unknown',
    physicalDiskKey: `dev:${dev}`,
    busProtocol: null,
    isDiskImage: false,
    isNetwork: false,
  };
}

/** Warnings shown next to a destination in the picker. */
export function destinationWarnings(v: VolumeInfo): string[] {
  const out: string[] = [];
  if (v.fsType === 'fat32' || v.fsType === 'fat16')
    out.push(`${v.fsType.toUpperCase()}: files > 4 GiB cannot be stored`);
  if (v.fsType === 'apfs' || v.fsType === 'hfs+')
    out.push(`${v.fsType.toUpperCase()}: not readable on Windows`);
  if (v.fsType === 'ntfs') out.push('NTFS: read-only on macOS by default');
  if (v.isNetwork) out.push('Network volume: slower, registry kept locally');
  if (v.readOnly) out.push('Read-only volume');
  return out;
}

const CLOUD_MARKERS = [
  '/Library/Mobile Documents/',
  '/Library/CloudStorage/',
  '/Dropbox/',
  '/OneDrive',
  '/Google Drive/',
];

/** The cloud-sync folder containing `absPath`, if any (the sync client may move files after verification). */
export function cloudSyncFolderOf(absPath: string): string | null {
  const p = absPath.replace(/\\/g, '/');
  const hit = CLOUD_MARKERS.find((m) => p.includes(m));
  return hit === undefined ? null : p.slice(0, p.indexOf(hit) + hit.length);
}
