import { createRequire } from 'node:module';
import type { FileHash } from '@dit/shared';
import type { XXHash128 as XXHash128Class } from 'xxhash-addon';
import { DitError } from '../errors/index.js';

/** Incremental XXH3-128 hasher. Single use: `digestHex()` finalizes it. */
export interface StreamingHasher {
  update(chunk: Uint8Array): void;
  digestHex(): FileHash;
}

interface XxhashAddon {
  XXHash128: typeof XXHash128Class;
}

let addon: XxhashAddon | undefined;

/** Loads the native addon on first use (never at import time). */
function loadAddon(): XxhashAddon {
  if (addon) return addon;
  try {
    const require = createRequire(import.meta.url);
    addon = require('xxhash-addon') as XxhashAddon;
    return addon;
  } catch (cause) {
    throw new DitError(
      'DEPENDENCY_MISSING',
      'native xxh128 binding (xxhash-addon) could not be loaded',
      { dependency: 'xxhash-addon' },
      { cause },
    );
  }
}

/**
 * The addon has no runtime type checks and crashes the process (SIGSEGV) on non-Buffer input,
 * so every value is checked here and wrapped as a zero-copy Buffer view.
 */
function asBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  throw new DitError('INVALID_INPUT', 'xxh128 input must be a Uint8Array', {
    received: typeof data,
  });
}

const ZERO_SEED = Buffer.alloc(8);

export function createXxh128(): StreamingHasher {
  const state = new (loadAddon().XXHash128)(ZERO_SEED);
  let done = false;
  const assertOpen = (): void => {
    if (done) throw new DitError('INTERNAL', 'xxh128 hasher already finalized (single use)');
  };
  return {
    update(chunk: Uint8Array): void {
      assertOpen();
      state.update(asBuffer(chunk));
    },
    digestHex(): FileHash {
      assertOpen();
      done = true;
      return state.digest().toString('hex') as FileHash;
    },
  };
}

/** One-shot xxh128 of `data`, canonical big-endian lowercase hex. */
export function xxh128Hex(data: Uint8Array): FileHash {
  const h = createXxh128();
  h.update(data);
  return h.digestHex();
}

/** Reference vectors from Python `xxhash.xxh3_128_hexdigest` (docs/research/libraries.md §1). */
export const XXH128_SELF_TEST: { input: 'empty' | 'pattern-1MiB'; expectedHex: string }[] = [
  { input: 'empty', expectedHex: '99aa06d3014798d86001c324468d497f' },
  { input: 'pattern-1MiB', expectedHex: '53738d98098cabba6e0d7ac36b8c10ff' },
];

/** `buf[i] = i % 251`, the pattern used by the research vectors. */
export function patternBytes(length: number): Uint8Array {
  const buf = new Uint8Array(length);
  for (let i = 0; i < length; i++) buf[i] = i % 251;
  return buf;
}

const SELF_TEST_CHUNKS = [1, 63, 64, 1000, 4096, 65_536];

/**
 * Checks the native binding against the reference vectors, both one-shot and fed in uneven chunks.
 * Never throws: a missing binding is reported as a failure.
 */
export function selfTestXxh128(): { ok: boolean; failures: string[] } {
  const failures: string[] = [];
  for (const { input, expectedHex } of XXH128_SELF_TEST) {
    try {
      const data = input === 'empty' ? new Uint8Array(0) : patternBytes(1024 * 1024);
      const oneShot = xxh128Hex(data);
      if (oneShot !== expectedHex)
        failures.push(`${input} one-shot: got ${oneShot}, expected ${expectedHex}`);

      const h = createXxh128();
      for (let off = 0, i = 0; off < data.length; i++) {
        const size = SELF_TEST_CHUNKS[i % SELF_TEST_CHUNKS.length] ?? 1;
        h.update(data.subarray(off, off + size));
        off += size;
      }
      const streamed = h.digestHex();
      if (streamed !== expectedHex)
        failures.push(`${input} streaming: got ${streamed}, expected ${expectedHex}`);
    } catch (e) {
      failures.push(`${input}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { ok: failures.length === 0, failures };
}
