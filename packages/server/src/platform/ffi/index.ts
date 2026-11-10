import {
  assertByteCount,
  dependencyMissing,
  noCapabilities,
  openPlainReader,
  type NativeOs,
} from './capabilities.js';
import { createDarwinOs } from './darwin.js';
import { createWin32Os } from './win32.js';

export type { FfiCapabilities, NativeOs, UncachedReader } from './capabilities.js';

/** Unsupported platforms: plain cached reads only, every other call throws DEPENDENCY_MISSING. */
function createOtherOs(): NativeOs {
  const unsupported = (what: string) => (): never => {
    throw dependencyMissing(`${what} on ${process.platform}`);
  };
  return {
    capabilities: () => ({
      ...noCapabilities('other'),
      errors: [`unsupported platform: ${process.platform}`],
    }),
    setNoCache: unsupported('setNoCache'),
    fullFsync: unsupported('fullFsync'),
    renameNoReplace: unsupported('renameNoReplace'),
    hideFile: unsupported('hideFile'),
    preallocate: (_fd, bytes) => {
      assertByteCount('bytes', bytes);
      return false;
    },
    openUncachedReader: openPlainReader,
    setPreventSleep: unsupported('setPreventSleep'),
  };
}

let instance: NativeOs | undefined;

/**
 * The OS primitives for this process (memoized). Never throws: FFI libraries and symbols load lazily on
 * first use; failures show up as false capabilities plus `capabilities().errors`, and the affected
 * methods fall back (uncached reader → plain reader) or throw DitError DEPENDENCY_MISSING.
 */
export function loadNativeOs(): NativeOs {
  instance ??=
    process.platform === 'darwin'
      ? createDarwinOs()
      : process.platform === 'win32'
        ? createWin32Os()
        : createOtherOs();
  return instance;
}
