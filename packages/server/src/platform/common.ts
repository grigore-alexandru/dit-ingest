import { createHash } from 'node:crypto';
import type { FsType } from '@dit/shared';
import type { SleepHandle, WatchHandle } from './types.js';

/** Interval of the reconciliation poll that backs up mount events (research §2: 3–5 s). */
export const VOLUME_POLL_INTERVAL_MS = 4_000;
/** Debounce for bursts of mount events (research §2: 300–500 ms). */
export const VOLUME_EVENT_DEBOUNCE_MS = 400;

const HFS_NAMESPACE = Buffer.from('B3E20F39F29211D697A400306543ECAC', 'hex');

function u32le(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

/**
 * macOS-style VolumeUUID (UUID v3) of a FAT/exFAT volume, derived from its on-disk serial
 * (research §1.5). exFAT: omit `totalSectors`. FAT12/16/32: pass the boot-sector total sector count.
 */
export function macFatVolumeUuid(serial: number, totalSectors?: number): string {
  const parts = [HFS_NAMESPACE, u32le(serial)];
  if (totalSectors !== undefined) parts.push(u32le(totalSectors));
  const h = createHash('md5').update(Buffer.concat(parts)).digest();
  h.writeUInt8((h.readUInt8(6) & 0x0f) | 0x30, 6); // version 3
  h.writeUInt8((h.readUInt8(8) & 0x3f) | 0x80, 8); // RFC 4122 variant
  const x = h.toString('hex').toUpperCase();
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Volume serial as 8 uppercase hex chars (Windows shows it as XXXX-XXXX). */
export function formatVolumeSerial(serial: number): string {
  return (serial >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

/** Lowercase server name of a share: `//srv/share`, `smb://srv/share`, `\\srv\share` → `srv`. */
export function networkServer(share: string): string {
  const s = share.replace(/^[a-z]+:\/\//i, '').replace(/^[\\/]+/, '');
  return (s.split(/[\\/]/)[0] ?? s).toLowerCase();
}

/** Maps an OS filesystem name (diskutil FilesystemType/Name, Windows FileSystem) to `FsType`. */
export function normalizeFsType(raw: string, detail = ''): FsType {
  const r = raw.trim().toLowerCase();
  const d = detail.trim().toLowerCase();
  switch (r) {
    case 'exfat':
      return 'exfat';
    case 'fat32':
      return 'fat32';
    case 'fat':
    case 'fat16':
    case 'fat12':
      return 'fat16';
    case 'msdos':
      return d.includes('fat32')
        ? 'fat32'
        : d.includes('fat16') || d.includes('fat12')
          ? 'fat16'
          : 'fat32';
    case 'apfs':
      return 'apfs';
    case 'hfs':
    case 'hfs+':
      return 'hfs+';
    case 'ntfs':
      return 'ntfs';
    case 'refs':
      return 'refs';
    case 'smbfs':
    case 'smb':
    case 'cifs':
      return 'smb';
    case 'afpfs':
    case 'afp':
      return 'afp';
    case 'nfs':
      return 'nfs';
    default:
      return 'other';
  }
}

/**
 * One shared OS assertion for many holders: `start` runs when the first holder arrives and the
 * returned stop function runs when the last one releases.
 */
export function createRefCountedHold(start: () => () => void): (reason: string) => SleepHandle {
  let holders = 0;
  let stop: (() => void) | null = null;
  return () => {
    holders += 1;
    if (holders === 1) stop = start();
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        holders -= 1;
        if (holders === 0 && stop !== null) {
          const s = stop;
          stop = null;
          s();
        }
      },
    };
  };
}

export interface PollingWatcherOptions {
  intervalMs: number;
  /** Cheap snapshot of the mounted-volume set; a different value means "something changed". */
  signature: () => Promise<string>;
  onChange: () => void;
  now?: () => number;
}

/**
 * Reconciliation poll: compares a volume-set signature every `intervalMs`, and also fires after a
 * wall-clock jump of more than 2× the interval (the machine slept), as research §2 recommends.
 * Signature errors are ignored (the next tick retries).
 */
export function createPollingWatcher(opts: PollingWatcherOptions): WatchHandle {
  const now = opts.now ?? Date.now;
  let last: string | null = null;
  let lastTick = now();
  let closed = false;
  let timer: NodeJS.Timeout | null = null;

  const tick = async (): Promise<void> => {
    const t = now();
    const slept = t - lastTick > 2 * opts.intervalMs;
    lastTick = t;
    let sig: string | null = null;
    try {
      sig = await opts.signature();
    } catch {
      sig = null;
    }
    if (closed) return;
    if (sig !== null) {
      if (last !== null && sig !== last) opts.onChange();
      else if (slept) opts.onChange();
      last = sig;
    } else if (slept) {
      opts.onChange();
    }
  };
  const schedule = (): void => {
    if (closed) return;
    timer = setTimeout(() => {
      void tick().finally(schedule);
    }, opts.intervalMs);
    timer.unref();
  };
  void tick().finally(schedule);
  return {
    close() {
      closed = true;
      if (timer !== null) clearTimeout(timer);
    },
  };
}

/** Trailing-edge debounce; `cancel` drops a pending call. */
export function debounce(fn: () => void, ms: number): { (): void; cancel(): void } {
  let timer: NodeJS.Timeout | null = null;
  const call = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn();
    }, ms);
    timer.unref();
  };
  call.cancel = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return call;
}
