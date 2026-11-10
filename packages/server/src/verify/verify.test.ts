/* eslint-disable @typescript-eslint/no-non-null-assertion -- test assertions on known-present values */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import type { DriveId, WriteGuard } from '@dit/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeClock } from '../clock/index.js';
import { xxh128Hex } from '../hash/index.js';
import { writeGeneration } from '../mhl/index.js';
import { DriveRegistry } from '../registry/index.js';
import {
  healthCheckScrub,
  paranoidSourceCheck,
  proposeRepairs,
  findingsFromScrub,
  verifyAgainstManifest,
} from './index.js';

const guard: WriteGuard = { assertWritable: () => undefined };
const clock = createFakeClock(Date.UTC(2026, 10, 9, 12));
let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-verify-'));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

async function put(root: string, rel: string, content: string): Promise<void> {
  await fs.mkdir(nodePath.dirname(nodePath.join(root, rel)), { recursive: true });
  await fs.writeFile(nodePath.join(root, rel), content);
}

async function project(root: string): Promise<void> {
  await put(root, 'Clips/a.mov', 'alpha-content');
  await put(root, 'Clips/b.mov', 'bravo-content');
  await writeGeneration({
    projectRoot: root,
    entries: ['a', 'b'].map((n) => ({
      relPath: `Clips/${n}.mov`,
      sizeBytes: 13,
      mtimeUtc: '2026-11-02T12:00:00Z',
      xxh128: xxh128Hex(Buffer.from(`${n === 'a' ? 'alpha' : 'bravo'}-content`)),
      action: 'original' as const,
      hashDateUtc: '2026-11-02T12:00:00Z',
    })),
    creator: { tool: 'DIT Ingest', version: '0', hostname: 'h' },
    process: 'transfer',
    ignore: [],
    nowUtc: '2026-11-02T12:00:00Z',
    guard,
  });
}

describe('verifyAgainstManifest', () => {
  it('passes on an intact copy, detects a flipped byte, missing and extra files', async () => {
    const root = nodePath.join(tmp, 'P');
    await project(root);
    expect((await verifyAgainstManifest(root, { cold: false })).passed).toBe(true);

    const buf = await fs.readFile(nodePath.join(root, 'Clips/a.mov'));
    buf[3] = buf[3]! ^ 0x01;
    await fs.writeFile(nodePath.join(root, 'Clips/a.mov'), buf);
    await fs.rm(nodePath.join(root, 'Clips/b.mov'));
    await put(root, 'Clips/c.mov', 'x');
    const r = await verifyAgainstManifest(root, { cold: true });
    expect(r.mode).toBe('cold');
    expect(r.passed).toBe(false);
    expect(r.issues.map((i) => [i.kind, i.relPath]).sort()).toEqual([
      ['extra', 'Clips/c.mov'],
      ['mismatch', 'Clips/a.mov'],
      ['missing', 'Clips/b.mov'],
    ]);
  });

  it('paranoid source check flags a source that differs from the copies', async () => {
    const src = nodePath.join(tmp, 'card');
    await put(src, 'DCIM/x.arw', 'xyz');
    const r = await paranoidSourceCheck(src, [
      { relPath: 'DCIM/x.arw', xxh128: xxh128Hex(Buffer.from('xyZ')) },
    ]);
    expect(r.issues.map((i) => i.kind)).toEqual(['mismatch']);
  });
});

describe('health check + repair proposals', () => {
  it('scrub finds bit rot, sets the 90-day reminder and proposes repair from an intact replica', async () => {
    const drives = (['drive-a', 'drive-b'] as DriveId[]).map((driveId) => {
      const driveRoot = nodePath.join(tmp, driveId);
      return {
        driveId,
        driveRoot,
        registry: DriveRegistry.open({ driveRoot, driveId, isNetwork: false, guard, clock }),
      };
    });
    try {
      const hash = xxh128Hex(Buffer.from('media'));
      for (const d of drives) {
        await put(d.driveRoot, 'P/m.mov', 'media');
        const f = d.registry.files.insert({
          hash,
          size: 5,
          originalCardPath: 'DCIM/m.mov',
          originalName: 'm.mov',
          cardId: null,
          cardGeneration: null,
          cameraSerial: null,
          originalTime: null,
          correctedTimeUtc: null,
          timeSource: null,
          timeConfidence: null,
          projectId: null,
          sessionId: null,
        });
        d.registry.files.markVerified(f.fileId, d.driveId, 'P/m.mov', hash);
      }
      await put(drives[0]!.driveRoot, 'P/m.mov', 'mediA');
      const progress: number[] = [];
      const scrub = await healthCheckScrub({
        ...drives[0]!,
        clock,
        onProgress: (p) => progress.push(p.filesDone),
      });
      expect(scrub.issues.map((i) => i.kind)).toEqual(['mismatch']);
      expect(scrub.nextReminderDate).toBe('2027-02-07');
      expect(progress.at(-1)).toBe(1);
      const prop = await proposeRepairs({
        findings: findingsFromScrub(scrub, drives[0]!.registry),
        drives,
        clock,
      });
      expect(prop.items).toHaveLength(1);
      expect(prop.items[0]!.good).toEqual({ driveId: 'drive-b', relPath: 'P/m.mov' });
      expect(await fs.readFile(nodePath.join(drives[0]!.driveRoot, 'P/m.mov'), 'utf8')).toBe(
        'mediA',
      );
    } finally {
      for (const d of drives) d.registry.close();
    }
  });
});
