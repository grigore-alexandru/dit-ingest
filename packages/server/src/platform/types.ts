import type { VolumeInfo } from '@dit/shared';

export type MachineKind = 'laptop' | 'desktop';

export interface WatchHandle {
  close(): void;
}

export interface SleepHandle {
  /** Idempotent. The OS assertion is dropped when the last holder releases. */
  release(): void;
}

/**
 * Everything OS-specific about volumes. Implementations live in `platform/darwin` and
 * `platform/win32`; callers never branch on the OS themselves.
 */
export interface PlatformProvider {
  /** Mounted, user-visible volumes (system-internal volumes are hidden). Read-only. */
  listVolumes(): Promise<VolumeInfo[]>;
  /** Calls `onChange` (debounced) when the set of mounted volumes may have changed, and after wake. */
  watchVolumes(onChange: () => void): WatchHandle;
  /** Safe, non-forcing eject. Throws `DitError` (LOCKED when the OS vetoes because the volume is busy). */
  eject(volume: VolumeInfo): Promise<void>;
  /** Prevents idle system sleep until released (reference counted). */
  preventSleep(reason: string): SleepHandle;
  machineKind(): Promise<MachineKind>;
}
