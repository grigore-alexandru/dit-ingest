import { ExifTool } from 'exiftool-vendored';
import { resolveAppPaths } from '../config/index.js';
import { selfTestXxh128 } from '../hash/index.js';
import { loadNativeOs } from '../platform/ffi/index.js';
import type { PreflightDeps } from './dependencies.js';

/** Builds the real dependencies used by `--preflight`. */
export function buildPreflightDeps(): PreflightDeps {
  return {
    selfTest: selfTestXxh128,
    ffiCapabilities: () => loadNativeOs().capabilities(),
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
