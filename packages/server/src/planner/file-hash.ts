import fs from 'node:fs/promises';
import type { FileHash } from '@dit/shared';
import { DitError } from '../errors/index.js';
import { createXxh128 } from '../hash/index.js';

/** Size of each partial-hash region (spec: "primul și ultimul MB"). */
export const PARTIAL_REGION_BYTES = 1024 * 1024;
const FULL_CHUNK_BYTES = 8 * 1024 * 1024;

async function readFully(fh: fs.FileHandle, buf: Uint8Array, position: number): Promise<number> {
  let done = 0;
  while (done < buf.byteLength) {
    const { bytesRead } = await fh.read(buf, done, buf.byteLength - done, position + done);
    if (bytesRead === 0) break;
    done += bytesRead;
  }
  return done;
}

function readFailed(absPath: string, err: unknown): DitError {
  return new DitError('READ_ERROR', `Cannot read ${absPath}`, { path: absPath }, { cause: err });
}

/**
 * xxh128 over the first and the last MiB of a file (the whole file when it is at most 2 MiB).
 * Opens read-only (G1). `sizeBytes` is the size seen by the scanner: a different size on disk means the file
 * changed since the scan, and the read fails with SOURCE_CHANGED.
 */
export async function partialHash(absPath: string, sizeBytes: number): Promise<string> {
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(absPath, 'r');
  } catch (err) {
    throw readFailed(absPath, err);
  }
  try {
    const st = await fh.stat();
    if (st.size !== sizeBytes) {
      throw new DitError('SOURCE_CHANGED', `Size of ${absPath} changed since the scan`, {
        path: absPath,
        expected: sizeBytes,
        actual: st.size,
      });
    }
    const h = createXxh128();
    if (sizeBytes <= 2 * PARTIAL_REGION_BYTES) {
      const buf = new Uint8Array(sizeBytes);
      const n = await readFully(fh, buf, 0);
      h.update(buf.subarray(0, n));
    } else {
      const head = new Uint8Array(PARTIAL_REGION_BYTES);
      const tail = new Uint8Array(PARTIAL_REGION_BYTES);
      h.update(head.subarray(0, await readFully(fh, head, 0)));
      h.update(tail.subarray(0, await readFully(fh, tail, sizeBytes - PARTIAL_REGION_BYTES)));
    }
    return h.digestHex();
  } catch (err) {
    if (err instanceof DitError) throw err;
    throw readFailed(absPath, err);
  } finally {
    await fh.close();
  }
}

/** Full xxh128 of a file, read sequentially in 8 MiB blocks, read-only (G1). */
export async function fullHash(absPath: string, sizeBytes: number): Promise<FileHash> {
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(absPath, 'r');
  } catch (err) {
    throw readFailed(absPath, err);
  }
  try {
    const h = createXxh128();
    const buf = new Uint8Array(Math.min(FULL_CHUNK_BYTES, Math.max(sizeBytes, 1)));
    let position = 0;
    for (;;) {
      const n = await readFully(fh, buf, position);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
      position += n;
      if (n < buf.byteLength) break;
    }
    if (position !== sizeBytes) {
      throw new DitError('SOURCE_CHANGED', `Size of ${absPath} changed since the scan`, {
        path: absPath,
        expected: sizeBytes,
        actual: position,
      });
    }
    return h.digestHex();
  } catch (err) {
    if (err instanceof DitError) throw err;
    throw readFailed(absPath, err);
  } finally {
    await fh.close();
  }
}

/** Memoizes partial/full hashes per absolute path so each file is read at most once per kind. */
export class HashCache {
  readonly #partial = new Map<string, Promise<string>>();
  readonly #full = new Map<string, Promise<FileHash>>();

  partial(absPath: string, sizeBytes: number): Promise<string> {
    let p = this.#partial.get(absPath);
    if (p === undefined) {
      p = partialHash(absPath, sizeBytes);
      this.#partial.set(absPath, p);
    }
    return p;
  }

  full(absPath: string, sizeBytes: number): Promise<FileHash> {
    let p = this.#full.get(absPath);
    if (p === undefined) {
      p = fullHash(absPath, sizeBytes);
      this.#full.set(absPath, p);
    }
    return p;
  }
}

/** Runs `fn` over `items` with at most `limit` in flight; results keep the input order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}
