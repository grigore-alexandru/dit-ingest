import type { FileHash } from '@dit/shared';
import { DitError } from '../errors/index.js';
import { createXxh128 } from '../hash/index.js';
import { loadNativeOs, type NativeOs, type UncachedReader } from '../platform/ffi/index.js';

export const VERIFY_BUFFER_BYTES = 8 * 1024 * 1024;

export interface HashedFile {
  hash: FileHash;
  sizeBytes: number;
  /** false → the bytes may have come from the OS cache. */
  cacheBypassed: boolean;
}

export interface HashFileOptions {
  nativeOs?: NativeOs;
  /** Reused between calls to keep memory flat. */
  buffer?: Uint8Array;
  onBytes?: (n: number) => void;
}

const yieldToLoop = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/**
 * xxh128 of a file read read-only through the uncached reader (F_NOCACHE / NO_BUFFERING; falls back to
 * a cached read, reported via `cacheBypassed`). Never writes. Errors: NOT_FOUND, READ_ERROR.
 */
export async function hashFileUncached(
  absPath: string,
  opts: HashFileOptions = {},
): Promise<HashedFile> {
  const os = opts.nativeOs ?? loadNativeOs();
  const buffer = opts.buffer ?? new Uint8Array(VERIFY_BUFFER_BYTES);
  let reader: UncachedReader;
  try {
    reader = os.openUncachedReader(absPath);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    throw new DitError(
      code === 'ENOENT' ? 'NOT_FOUND' : 'READ_ERROR',
      `Cannot open ${absPath} for verification`,
      { path: absPath, errno: code ?? null },
      { cause },
    );
  }
  try {
    const h = createXxh128();
    let position = 0;
    for (;;) {
      let n: number;
      try {
        n = reader.read(buffer, position);
      } catch (cause) {
        throw new DitError(
          'READ_ERROR',
          `Read error while verifying ${absPath}`,
          { path: absPath, position },
          { cause },
        );
      }
      if (n === 0) break;
      h.update(buffer.subarray(0, n));
      position += n;
      opts.onBytes?.(n);
      if (n < buffer.byteLength) break;
      await yieldToLoop();
    }
    return { hash: h.digestHex(), sizeBytes: position, cacheBypassed: reader.cacheBypassed };
  } finally {
    reader.close();
  }
}
