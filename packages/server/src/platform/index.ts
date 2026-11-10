import { DitError } from '../errors/index.js';
import { createDarwinProvider } from './darwin/provider.js';
import type { PlatformProvider } from './types.js';
import { createWin32Provider } from './win32/provider.js';

export type { MachineKind, PlatformProvider, SleepHandle, WatchHandle } from './types.js';
export { macFatVolumeUuid, formatVolumeSerial } from './common.js';

let cached: PlatformProvider | null = null;

/** The provider for the running OS (one instance per process). */
export function getPlatformProvider(
  platform: NodeJS.Platform = process.platform,
): PlatformProvider {
  if (platform === process.platform && cached !== null) return cached;
  let provider: PlatformProvider;
  if (platform === 'darwin') provider = createDarwinProvider();
  else if (platform === 'win32') provider = createWin32Provider();
  else throw new DitError('DEPENDENCY_MISSING', `Unsupported platform: ${platform}`, { platform });
  if (platform === process.platform) cached = provider;
  return provider;
}
