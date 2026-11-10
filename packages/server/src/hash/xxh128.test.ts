import { randomFillSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isDitError } from '../errors/index.js';
import {
  createXxh128,
  patternBytes,
  selfTestXxh128,
  XXH128_SELF_TEST,
  xxh128Hex,
} from './xxh128.js';

const MiB = 1024 * 1024;

describe('xxh128', () => {
  it('matches the Python xxh3_128_hexdigest reference vectors', () => {
    const [empty, pattern] = XXH128_SELF_TEST;
    expect(xxh128Hex(new Uint8Array(0))).toBe(empty?.expectedHex);
    expect(xxh128Hex(patternBytes(MiB))).toBe(pattern?.expectedHex);
    expect(xxh128Hex(Buffer.from('abc'))).toBe('06b05ab6733a618578af5f94892f3950');
  });

  it('outputs 32 lowercase hex chars', () => {
    expect(xxh128Hex(Buffer.from('abc'))).toMatch(/^[0-9a-f]{32}$/);
  });

  it('streaming over 8 MiB chunks equals one-shot', () => {
    const data = randomFillSync(new Uint8Array(40 * MiB + 12_345));
    const h = createXxh128();
    for (let off = 0; off < data.length; off += 8 * MiB)
      h.update(data.subarray(off, off + 8 * MiB));
    expect(h.digestHex()).toBe(xxh128Hex(data));
  });

  it('hashes Uint8Array views by their own bytes only (offset/length respected)', () => {
    const backing = patternBytes(MiB + 300);
    const view = backing.subarray(100, 100 + MiB);
    const copy = new Uint8Array(view); // fresh buffer, offset 0
    expect(xxh128Hex(view)).toBe(xxh128Hex(copy));
    expect(xxh128Hex(view)).not.toBe(xxh128Hex(backing));
  });

  it('rejects non-Uint8Array input with INVALID_INPUT instead of crashing the process', () => {
    const h = createXxh128();
    for (const bad of ['abc', 42, null, undefined, {}, new ArrayBuffer(4), [1, 2]]) {
      let caught: unknown;
      try {
        (h.update as (c: unknown) => void)(bad);
      } catch (e) {
        caught = e;
      }
      expect(isDitError(caught, 'INVALID_INPUT')).toBe(true);
    }
    expect(h.digestHex()).toBe(XXH128_SELF_TEST[0]?.expectedHex);
  });

  it('is single use: update/digest after digestHex throws', () => {
    const h = createXxh128();
    h.update(Buffer.from('abc'));
    h.digestHex();
    expect(() => {
      h.update(Buffer.from('x'));
    }).toThrow(/single use/);
    expect(() => h.digestHex()).toThrow(/single use/);
  });

  it('independent hashers do not share state', () => {
    const a = createXxh128();
    const b = createXxh128();
    a.update(Buffer.from('abc'));
    b.update(Buffer.from('xyz'));
    expect(a.digestHex()).toBe('06b05ab6733a618578af5f94892f3950');
    expect(b.digestHex()).toBe(xxh128Hex(Buffer.from('xyz')));
  });

  it('selfTestXxh128 passes', () => {
    expect(selfTestXxh128()).toEqual({ ok: true, failures: [] });
  });

  it('benchmark smoke: 1 GiB in 8 MiB chunks (printed, not asserted)', () => {
    const chunk = randomFillSync(new Uint8Array(8 * MiB));
    const h = createXxh128();
    const start = process.hrtime.bigint();
    for (let i = 0; i < 128; i++) h.update(chunk);
    h.digestHex();
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    process.stdout.write(`xxh128 benchmark: ${(2 ** 30 / 1e9 / seconds).toFixed(1)} GB/s\n`);
  });
});
