import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPollingWatcher,
  createRefCountedHold,
  debounce,
  formatVolumeSerial,
  macFatVolumeUuid,
  networkServer,
  normalizeFsType,
} from './common.js';

describe('macFatVolumeUuid (research §1.5 verified vectors)', () => {
  it('exFAT: serial only', () => {
    expect(macFatVolumeUuid(0x6af2a23b)).toBe('A2AD48C0-E0A5-3920-94B6-A5C9CE380030');
  });
  it('FAT32: serial + BPB_TotSec32', () => {
    expect(macFatVolumeUuid(0x69ad1c1c, 131070)).toBe('D68C5653-B4E6-387C-8DD8-7B6843543545');
  });
  it('FAT16: serial + BPB_TotSec16', () => {
    expect(macFatVolumeUuid(0x97151c1d, 32767)).toBe('6902CF7E-E50E-31D3-82F0-00FDA55EFB86');
  });
});

describe('formatVolumeSerial / networkServer / normalizeFsType', () => {
  it('formats serials as 8 uppercase hex chars', () => {
    expect(formatVolumeSerial(1794286139)).toBe('6AF2A23B');
    expect(formatVolumeSerial(0x1f)).toBe('0000001F');
  });
  it('extracts the server of a share', () => {
    expect(networkServer('//NAS01/footage')).toBe('nas01');
    expect(networkServer('\\\\nas01\\footage')).toBe('nas01');
    expect(networkServer('smb://nas.local/share')).toBe('nas.local');
  });
  it('maps OS filesystem names', () => {
    expect(normalizeFsType('exfat')).toBe('exfat');
    expect(normalizeFsType('msdos', 'MS-DOS FAT32')).toBe('fat32');
    expect(normalizeFsType('msdos', 'MS-DOS FAT16')).toBe('fat16');
    expect(normalizeFsType('FAT32')).toBe('fat32');
    expect(normalizeFsType('FAT')).toBe('fat16');
    expect(normalizeFsType('apfs')).toBe('apfs');
    expect(normalizeFsType('hfs')).toBe('hfs+');
    expect(normalizeFsType('NTFS')).toBe('ntfs');
    expect(normalizeFsType('ReFS')).toBe('refs');
    expect(normalizeFsType('smbfs')).toBe('smb');
    expect(normalizeFsType('afpfs')).toBe('afp');
    expect(normalizeFsType('nfs')).toBe('nfs');
    expect(normalizeFsType('ext4')).toBe('other');
  });
});

describe('createRefCountedHold', () => {
  it('starts once for many holders and stops after the last release (idempotent)', () => {
    const stop = vi.fn();
    const start = vi.fn(() => stop);
    const hold = createRefCountedHold(start);
    const a = hold('job a');
    const b = hold('job b');
    expect(start).toHaveBeenCalledTimes(1);
    a.release();
    a.release();
    expect(stop).not.toHaveBeenCalled();
    b.release();
    expect(stop).toHaveBeenCalledTimes(1);
    const c = hold('job c');
    expect(start).toHaveBeenCalledTimes(2);
    c.release();
    expect(stop).toHaveBeenCalledTimes(2);
  });
});

describe('createPollingWatcher', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires on a changed signature and after a wall-clock jump (wake), not on the first sample', async () => {
    vi.useFakeTimers();
    let now = 0;
    const sigs = ['a', 'a', 'b', 'b', 'b'];
    let i = 0;
    const onChange = vi.fn();
    const w = createPollingWatcher({
      intervalMs: 1000,
      signature: () => Promise.resolve(sigs[Math.min(i++, sigs.length - 1)] ?? 'b'),
      onChange,
      now: () => now,
    });
    await vi.advanceTimersByTimeAsync(0); // first sample "a"
    expect(onChange).not.toHaveBeenCalled();
    now += 1000;
    await vi.advanceTimersByTimeAsync(1000); // "a"
    expect(onChange).not.toHaveBeenCalled();
    now += 1000;
    await vi.advanceTimersByTimeAsync(1000); // "b" → change
    expect(onChange).toHaveBeenCalledTimes(1);
    now += 60_000; // machine slept
    await vi.advanceTimersByTimeAsync(1000); // "b" but time jumped
    expect(onChange).toHaveBeenCalledTimes(2);
    w.close();
    now += 1000;
    await vi.advanceTimersByTimeAsync(5000);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('survives signature errors', async () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    let n = 0;
    const w = createPollingWatcher({
      intervalMs: 100,
      signature: () =>
        n++ === 1 ? Promise.reject(new Error('diskutil busy')) : Promise.resolve(n > 2 ? 'y' : 'x'),
      onChange,
      now: () => n * 100,
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(100);
    expect(onChange).toHaveBeenCalledTimes(1);
    w.close();
  });
});

describe('debounce', () => {
  it('collapses bursts and can be cancelled', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = debounce(fn, 400);
    d();
    d();
    vi.advanceTimersByTime(399);
    d();
    vi.advanceTimersByTime(400);
    expect(fn).toHaveBeenCalledTimes(1);
    d();
    d.cancel();
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
