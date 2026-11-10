import type { FolderProgress, ProgressSnapshot } from '@dit/shared';
import { describe, expect, it } from 'vitest';
import { RateWindow } from './eta.js';
import { buildFolderTree, flattenTree } from './folders.js';
import { formatBytes, formatDuration, formatRate } from './format.js';
import {
  BYTES_PER_PARTICLE,
  emit,
  MAX_PARTICLES_PER_SEC,
  particlesPerSecond,
  visibleParticles,
} from './particles.js';
import { mergeFiles, sortFiles, statusBarModel } from './progress.js';

function snap(over: Partial<ProgressSnapshot> = {}): ProgressSnapshot {
  return {
    jobId: 'j' as ProgressSnapshot['jobId'],
    seq: 1,
    at: '2026-11-09T10:00:00.000Z' as ProgressSnapshot['at'],
    state: 'running',
    totals: {
      files: 10,
      filesVerified: 4,
      filesFailed: 1,
      bytes: 1_000_000_000,
      bytesDone: 250_000_000,
    },
    bytesPerSec: 120e6,
    sources: [],
    destinations: [],
    full: false,
    files: [],
    ...over,
  };
}

const file = (
  fileId: string,
  status: ProgressSnapshot['files'][number]['status'],
  name = fileId,
) => ({
  fileId,
  name,
  sourceVolumeKey: 'disk4s1',
  sizeBytes: 1,
  status,
  destinations: [],
  retries: 0,
  error: null,
});

describe('RateWindow (ETA moving average)', () => {
  it('reports no rate until samples span at least 1 s', () => {
    const w = new RateWindow();
    w.push(0, 0);
    w.push(500, 50e6);
    expect(w.rate()).toBeNull();
    expect(w.eta(1e9)).toBeNull();
  });

  it('averages Δbytes/Δt across the window, ignoring instantaneous jitter', () => {
    const w = new RateWindow(10_000);
    // 100 MB/s on average with alternating bursts.
    let bytes = 0;
    for (let t = 0; t <= 5_000; t += 500) {
      w.push(t, bytes);
      bytes += t % 1000 === 0 ? 80e6 : 20e6;
    }
    expect(w.rate()).toBeCloseTo(100e6, -5);
    expect(w.eta(500e6)).toBeCloseTo(5, 1);
  });

  it('drops samples older than the window so the average tracks recent speed', () => {
    const w = new RateWindow(2_000);
    w.push(0, 0);
    w.push(1_000, 200e6); // 200 MB/s early
    w.push(2_000, 400e6);
    w.push(3_000, 450e6); // 50 MB/s later
    w.push(4_000, 500e6);
    expect(w.rate()).toBeCloseTo(50e6, -3);
  });

  it('restarts when bytes or time go backwards (new series), and eta is 0 when nothing remains', () => {
    const w = new RateWindow();
    w.push(0, 0);
    w.push(2_000, 200e6);
    w.push(3_000, 10e6);
    expect(w.rate()).toBeNull();
    expect(w.eta(0)).toBe(0);
  });

  it('eta is null for zero throughput (paused / stalled)', () => {
    const w = new RateWindow();
    w.push(0, 100);
    w.push(2_000, 100);
    expect(w.rate()).toBe(0);
    expect(w.eta(1000)).toBeNull();
  });
});

describe('statusBarModel (status bar math)', () => {
  it('computes files, bytes, fraction, instantaneous and average rate and ETA from the snapshot', () => {
    const w = new RateWindow();
    w.push(0, 0);
    w.push(2_000, 200e6); // 100 MB/s average
    const m = statusBarModel(snap(), w, true);
    expect(m).toMatchObject({
      filesDone: 4,
      filesTotal: 10,
      filesFailed: 1,
      bytesDone: 250e6,
      bytesTotal: 1e9,
      bytesPerSec: 120e6,
    });
    expect(m.fraction).toBeCloseTo(0.25);
    expect(m.avgBytesPerSec).toBeCloseTo(100e6);
    expect(m.etaSec).toBeCloseTo(7.5); // 750 MB at 100 MB/s
  });

  it('never shows a rate or ETA while disconnected or not running', () => {
    const w = new RateWindow();
    w.push(0, 0);
    w.push(2_000, 200e6);
    for (const m of [
      statusBarModel(snap(), w, false),
      statusBarModel(snap({ state: 'paused' }), w, true),
    ]) {
      expect(m.bytesPerSec).toBeNull();
      expect(m.avgBytesPerSec).toBeNull();
      expect(m.etaSec).toBeNull();
      expect(m.bytesDone).toBe(250e6); // last known numbers stay visible
    }
  });

  it('ETA is 0 and fraction 1 when every byte is written; empty jobs have fraction 0', () => {
    const w = new RateWindow();
    const done = statusBarModel(
      snap({
        state: 'completed',
        totals: { files: 1, filesVerified: 1, filesFailed: 0, bytes: 10, bytesDone: 10 },
      }),
      w,
      true,
    );
    expect(done.etaSec).toBe(0);
    expect(done.fraction).toBe(1);
    expect(
      statusBarModel(
        snap({ totals: { files: 0, filesVerified: 0, filesFailed: 0, bytes: 0, bytesDone: 0 } }),
        w,
        true,
      ).fraction,
    ).toBe(0);
  });

  it('mergeFiles replaces on full snapshots and upserts deltas', () => {
    const a = mergeFiles(
      new Map(),
      snap({ full: true, files: [file('1', 'Pending'), file('2', 'Pending')] }),
    );
    const b = mergeFiles(a, snap({ files: [file('2', 'Copying')] }));
    expect([...b.values()].map((f) => f.status)).toEqual(['Pending', 'Copying']);
    const c = mergeFiles(b, snap({ full: true, files: [file('3', 'Verified')] }));
    expect([...c.keys()]).toEqual(['3']);
  });

  it('sortFiles puts active first, then problems, pending, finished', () => {
    const order = sortFiles([
      file('a', 'Verified'),
      file('b', 'Pending'),
      file('c', 'Failed'),
      file('d', 'Copying'),
      file('e', 'Verifying'),
    ]);
    expect(order.map((f) => f.fileId)).toEqual(['d', 'e', 'c', 'b', 'a']);
  });
});

describe('buildFolderTree (per-folder X of Y counters)', () => {
  const folders: FolderProgress[] = [
    { path: 'Photos/Day 01 - 04.11.2026', done: 10, total: 12, bytesDone: 100, bytesTotal: 120 },
    { path: 'Photos/Day 02 - 05.11.2026', done: 0, total: 8, bytesDone: 0, bytesTotal: 80 },
    { path: 'Videos/Day 01 - 04.11.2026', done: 3, total: 3, bytesDone: 30, bytesTotal: 30 },
    { path: 'Unsorted', done: 1, total: 2, bytesDone: 5, bytesTotal: 10 },
  ];

  it('creates intermediate folders that sum their subtree; leaves keep their own counters', () => {
    const root = buildFolderTree(folders);
    expect(root.done).toBe(14);
    expect(root.total).toBe(25);
    const photos = root.children.find((c) => c.name === 'Photos');
    expect(photos).toMatchObject({
      done: 10,
      total: 20,
      own: { done: 0, total: 0 },
      bytesDone: 100,
      bytesTotal: 200,
    });
    expect(photos?.children.map((c) => `${c.name}:${String(c.done)}/${String(c.total)}`)).toEqual([
      'Day 01 - 04.11.2026:10/12',
      'Day 02 - 05.11.2026:0/8',
    ]);
  });

  it('flattens depth-first in natural order with depths', () => {
    const rows = flattenTree(buildFolderTree(folders)).map(
      ({ node, depth }) => `${String(depth)}:${node.name}`,
    );
    expect(rows).toEqual([
      '0:Photos',
      '1:Day 01 - 04.11.2026',
      '1:Day 02 - 05.11.2026',
      '0:Unsorted',
      '0:Videos',
      '1:Day 01 - 04.11.2026',
    ]);
  });

  it('sums repeated paths and handles files at an intermediate level', () => {
    const root = buildFolderTree([
      { path: 'A', done: 1, total: 1, bytesDone: 1, bytesTotal: 1 },
      { path: 'A/B', done: 0, total: 2, bytesDone: 0, bytesTotal: 2 },
      { path: 'A/B', done: 1, total: 1, bytesDone: 1, bytesTotal: 1 },
    ]);
    const a = root.children[0];
    expect(a).toMatchObject({ own: { done: 1, total: 1 }, done: 2, total: 4 });
    expect(a?.children[0]).toMatchObject({ done: 1, total: 3 });
  });
});

describe('particle density mapping', () => {
  it('is proportional to throughput', () => {
    expect(particlesPerSecond(BYTES_PER_PARTICLE * 5)).toBe(5);
    expect(particlesPerSecond(200e6) / particlesPerSecond(100e6)).toBeCloseTo(2);
    expect(visibleParticles(100e6)).toBeCloseTo(2 * visibleParticles(50e6));
  });

  it('is zero without data and capped for rendering', () => {
    expect(particlesPerSecond(0)).toBe(0);
    expect(particlesPerSecond(null)).toBe(0);
    expect(particlesPerSecond(Number.NaN)).toBe(0);
    expect(particlesPerSecond(-5)).toBe(0);
    expect(particlesPerSecond(1e12)).toBe(MAX_PARTICLES_PER_SEC);
  });

  it('emits the exact long-run count via fractional carry', () => {
    let carry = 0;
    let total = 0;
    for (let i = 0; i < 600; i++) {
      const out = emit(carry, 100e6, 1 / 60); // 10 s at 60 fps
      carry = out.carry;
      total += out.spawn;
    }
    expect(total).toBeGreaterThanOrEqual(Math.floor(particlesPerSecond(100e6) * 10) - 1);
    expect(total).toBeLessThanOrEqual(Math.ceil(particlesPerSecond(100e6) * 10));
    expect(emit(0.9, 0, 1)).toEqual({ spawn: 0, carry: 0 });
  });
});

describe('format', () => {
  it('formats decimal units, MB/s and durations', () => {
    expect(formatBytes(1_500_000_000)).toBe('1.5 GB');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatRate(265_400_000)).toBe('265.4 MB/s');
    expect(formatRate(null)).toBe('—');
    expect(formatDuration(3725)).toBe('1:02:05');
    expect(formatDuration(65)).toBe('1:05');
    expect(formatDuration(null)).toBe('—');
  });
});
