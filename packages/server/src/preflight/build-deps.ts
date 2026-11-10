import { ExifTool } from 'exiftool-vendored';
import { resolveAppPaths } from '../config/index.js';
import type { PreflightDeps } from './dependencies.js';

/**
 * Builds the dependencies used by `--preflight`. The hash self-test and FFI capabilities are the
 * integration points for the hash and platform modules: until they are connected, the two entries
 * below report failure so a preflight can never pass without those checks really running.
 * Connecting them = replace `selfTest` with `selfTestXxh128` and `ffiCapabilities` with
 * `() => loadNativeOs().capabilities()`.
 */
export function buildPreflightDeps(): PreflightDeps {
  return {
    selfTest: () => ({ ok: false, failures: ['hash module not connected to preflight'] }),
    ffiCapabilities: () => ({
      platform: 'other',
      nocacheRead: false,
      fullFsync: false,
      renameNoReplace: false,
      hideFile: false,
      preventSleep: false,
      preallocate: false,
      errors: ['platform module not connected to preflight'],
    }),
    exiftool: async () => {
      const et = new ExifTool({ maxProcs: 1 });
      try {
        return await et.version();
      } finally {
        await et.end();
      }
    },
    paths: resolveAppPaths(),
    platform: process.platform,
  };
}
