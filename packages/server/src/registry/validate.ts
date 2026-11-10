import type { FileHash } from '@dit/shared';
import { DitError } from '../errors/index.js';

const HASH_RE = /^[0-9a-f]{32}$/u;

/** xxh128 canonical form: 32 lowercase hex characters. */
export function assertFileHash(hash: string): asserts hash is FileHash {
  if (!HASH_RE.test(hash))
    throw new DitError('INVALID_INPUT', `Invalid xxh128 hash "${hash}"`, { hash });
}

export function assertSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new DitError('INVALID_INPUT', `Invalid file size ${String(size)}`, { size });
  }
}
