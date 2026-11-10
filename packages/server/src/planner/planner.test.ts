import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DriveId, ProjectId, ProjectSettings } from '@dit/shared';
import { createFakeClock } from '../clock/index.js';
import { isDitError } from '../errors/index.js';
import { xxh128Hex } from '../hash/index.js';
import {
  defaultCameraNames,
  failedRecord,
  MetadataReader,
  type MetadataRecord,
} from '../metadata/index.js';
import { DriveRegistry } from '../registry/index.js';
import { recordingGuard } from '../registry/test-helpers.js';
import {
  applyEdits,
  approvePlan,
  buildPlan,
  collectSourceFacts,
  registerFoundCopies,
  registryViewOf,
  revalidate,
  toCopyPlanInput,
  type BuildPlanInput,
  type DestinationInfo,
  type PlannerDeps,
} from './index.js';

const clock = createFakeClock(Date.UTC(2026, 10, 10, 12));
const PROJECT_ID = '11111111-1111-4111-8111-111111111111' as ProjectId;
const FOLDER = 'Trip - Testville - November 2026';
const DAY1 = `${FOLDER}/Photos/Day 01 - 02.11.2026`;

function project(over: Partial<ProjectSettings> = {}): ProjectSettings {
  return {
    projectId: PROJECT_ID,
    template: 'trip',
    name: 'Testville',
    monthLabel: null,
    startDate: '2026-11-02',
    endDate: '2026-11-10',
    zones: [{ zone: 'Europe/Bucharest', fromUtc: null }],
    cameraClocks: [],
    dayCutoff: '04:00',
    renameFiles: true,
    dayNightSplit: { enabled: false, eveningOffsetMinutes: 60 },
    requiredCopies: 2,
    ...over,
  };
}

/** Fake ExifTool: a Sony A6400 with the capture time per file name (default 2026-11-02 10:30:00 +02:00). */
function fakeMetadata(times: Record<string, string> = {}): PlannerDeps['metadata'] {
  return {
    readMetadata: (paths) =>
      Promise.resolve(
        paths.map((p): MetadataRecord => ({
          ...failedRecord(p, ''),
          error: null,
          make: 'SONY',
          model: 'ILCE-6400',
          bodySerial: '1234567',
          dateTimeOriginal: times[nodePath.basename(p)] ?? '2026:11:02 10:30:00',
          offsetTimeOriginal: '+02:00',
        })),
      ),
  };
}

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    return isDitError(e) ? e.code : 'not-a-dit-error';
  }
}

let tmp: string;
let card: string;
let dest: string;
const registries: DriveRegistry[] = [];

async function put(root: string, rel: string, content: string | Buffer): Promise<void> {
  const abs = nodePath.join(root, rel);
  await fs.mkdir(nodePath.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

function destInfo(over: Partial<DestinationInfo> = {}): DestinationInfo {
  return {
    destinationId: 'drive-a',
    root: dest,
    fsType: 'exfat',
    freeBytes: 100 * 1024 ** 3,
    readOnly: false,
    isNetwork: false,
    physicalDiskKey: 'disk-a',
    cloudSyncFolder: null,
    isSourceVolume: false,
    deviceKind: 'ssd',
    ...over,
  };
}

function deps(over: Partial<PlannerDeps> = {}): PlannerDeps {
  return {
    metadata: fakeMetadata(),
    registryFor: () => null,
    guard: recordingGuard(),
    clock,
    cameraNames: defaultCameraNames(),
    ...over,
  };
}

function input(over: Partial<BuildPlanInput> = {}): BuildPlanInput {
  return {
    project: project(),
    sources: [
      {
        sourceId: 'card-1',
        kind: 'card',
        root: card,
        label: 'CARD',
        cardId: null,
        generation: null,
        fingerprint: null,
      },
    ],
    destinations: [destInfo()],
    ...over,
  };
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-planner-'));
  card = nodePath.join(tmp, 'card');
  dest = nodePath.join(tmp, 'dest');
  await fs.mkdir(dest, { recursive: true });
  await put(card, 'DCIM/100MSDCF/DSC0001.ARW', 'raw-one');
  await put(card, 'DCIM/100MSDCF/DSC0002.ARW', 'raw-two');
  await put(card, 'DCIM/100MSDCF/DSC0002.JPG', 'jpg-two');
  await put(card, 'DCIM/100MSDCF/.DS_Store', 'junk');
});

afterEach(async () => {
  for (const r of registries.splice(0)) r.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('buildPlan', () => {
  it('plans a synthetic card: names, days, groups, accounting, write test', async () => {
    const d = deps();
    const plan = await buildPlan(input(), d);
    const byName = new Map(plan.items.map((i) => [i.name, i]));
    expect(byName.get('DSC0001.ARW')?.targets[0]?.relPath).toBe(
      `${DAY1}/20261102_103000_A6400_DSC0001.ARW`,
    );
    // RAW+JPEG stay together with the same prefix.
    expect(byName.get('DSC0002.JPG')?.targets[0]?.relPath).toBe(
      `${DAY1}/20261102_103000_A6400_DSC0002.JPG`,
    );
    expect(byName.get('DSC0002.JPG')?.groupId).toBe(byName.get('DSC0002.ARW')?.groupId);
    expect(byName.get('.DS_Store')).toMatchObject({ action: 'excluded', excludeReason: 'junk' });
    expect(plan.accounting.total).toMatchObject({ total: 4, copy: 3, excluded: 1, closes: true });
    expect(plan.cameras[0]?.label).toBe('A6400');
    expect(plan.destinations[0]?.writeTest?.ok).toBe(true);
    expect(await fs.readdir(nodePath.join(dest, '_DIT'))).toEqual([]);
    expect(plan.approvable).toBe(true);
    expect(plan.warnings.map((w) => w.code)).toContain('too-few-copies');
    expect(plan.space[0]?.marginBytes).toBe(2 * 1024 ** 3);
    expect(plan.planHash).toMatch(/^[0-9a-f]{64}$/);
    // Nothing on the card was touched.
    expect((await fs.readdir(nodePath.join(card, 'DCIM/100MSDCF'))).sort()).toEqual([
      '.DS_Store',
      'DSC0001.ARW',
      'DSC0002.ARW',
      'DSC0002.JPG',
    ]);
  });

  it('skips a file already verified in the registry and keeps copying new ones', async () => {
    const rel = `${DAY1}/20261102_103000_A6400_DSC0001.ARW`;
    await put(dest, rel, 'raw-one');
    const reg = DriveRegistry.open({
      driveRoot: dest,
      driveId: 'drive-a' as DriveId,
      isNetwork: false,
      guard: recordingGuard(),
      clock,
    });
    registries.push(reg);
    const rec = reg.files.insert({
      hash: xxh128Hex(Buffer.from('raw-one')),
      size: 7,
      originalCardPath: 'DCIM/100MSDCF/DSC0001.ARW',
      originalName: 'DSC0001.ARW',
      cardId: null,
      cardGeneration: null,
      cameraSerial: '1234567',
      originalTime: '2026:11:02 10:30:00',
      correctedTimeUtc: null,
      timeSource: null,
      timeConfidence: null,
      projectId: null,
      sessionId: null,
    });
    reg.files.markVerified(rec.fileId, 'drive-a' as DriveId, rel, rec.hash);
    const view = registryViewOf(reg);
    const plan = await buildPlan(input(), deps({ registryFor: () => view }));
    const one = plan.items.find((i) => i.name === 'DSC0001.ARW');
    expect(one).toMatchObject({ action: 'already-present', reason: 'registry-match' });
    expect(one?.targets[0]).toMatchObject({
      state: 'existing',
      relPath: rel,
      registerOnApply: false,
    });
    expect(plan.accounting.total).toMatchObject({ copy: 2, alreadyPresent: 1, closes: true });
  });

  it('recognizes an identical file with a lost registry and registers it on apply', async () => {
    const rel = `${DAY1}/20261102_103000_A6400_DSC0001.ARW`;
    await put(dest, rel, 'raw-one');
    const plan = await buildPlan(input(), deps());
    const one = plan.items.find((i) => i.name === 'DSC0001.ARW');
    expect(one?.action).toBe('already-present');
    expect(one?.targets[0]).toMatchObject({ presentVia: 'content', registerOnApply: true });
    expect(plan.adoption[0]?.state).toBe('adopted');
    const frozen = approvePlan(plan, plan.planHash, clock);
    const reg = DriveRegistry.open({
      driveRoot: dest,
      driveId: 'drive-a' as DriveId,
      isNetwork: false,
      guard: recordingGuard(),
      clock,
    });
    registries.push(reg);
    expect(registerFoundCopies(frozen, () => reg)).toBe(1);
    expect(reg.files.findOccupant('drive-a' as DriveId, rel)?.destination.status).toBe('Verified');
  });

  it('never overwrites: same name with different content gets a suffix and a conflict', async () => {
    const rel = `${DAY1}/20261102_103000_A6400_DSC0001.ARW`;
    await put(dest, rel, 'other!!');
    const plan = await buildPlan(input(), deps());
    const one = plan.items.find((i) => i.name === 'DSC0001.ARW');
    expect(one?.action).toBe('conflict');
    expect(one?.targets[0]).toMatchObject({
      state: 'conflict',
      relPath: `${DAY1}/20261102_103000_A6400_DSC0001_1.ARW`,
      conflictWith: rel,
    });
    expect(plan.warnings.map((w) => w.code)).toContain('name-conflicts');
    expect(plan.diff[0]?.conflicts.files).toBe(1);
  });

  it('dedupes dual-slot copies across cards by content', async () => {
    const card2 = nodePath.join(tmp, 'card2');
    await put(card2, 'DCIM/100MSDCF/DSC0001.ARW', 'raw-one');
    const plan = await buildPlan(
      input({
        sources: [
          ...input().sources,
          {
            sourceId: 'card-2',
            kind: 'card',
            root: card2,
            label: null,
            cardId: null,
            generation: null,
            fingerprint: null,
          },
        ],
      }),
      deps(),
    );
    const dup = plan.items.find((i) => i.sourceId === 'card-2');
    expect(dup).toMatchObject({
      action: 'duplicate',
      duplicateOf: 'card-1:DCIM/100MSDCF/DSC0001.ARW',
    });
    expect(plan.sources[1]?.cloneOf).toBe('card-1');
  });

  it('blocks a destination on the card and a failing preflight', async () => {
    const plan = await buildPlan(
      input({ destinations: [destInfo({ root: nodePath.join(card, 'DCIM'), freeBytes: 10 })] }),
      deps(),
    );
    const codes = plan.blockers.map((b) => b.code);
    expect(codes).toContain('destination-is-source');
    expect(codes).toContain('insufficient-space');
    expect(plan.destinations[0]?.writeTest).toBeNull();
    expect(plan.approvable).toBe(false);
  });

  it('inbox: pre-start footage blocks approval until the Day 00 proposal is accepted', async () => {
    const plan = await buildPlan(
      input(),
      deps({ metadata: fakeMetadata({ 'DSC0001.ARW': '2026:10:30 09:00:00' }) }),
    );
    const one = plan.items.find((i) => i.name === 'DSC0001.ARW');
    expect(one).toMatchObject({ action: 'inbox', reason: 'pre-start' });
    expect(one?.inbox?.proposedDay?.label).toBe('Day 00 - 30.10.2026');
    expect(plan.blockers.map((b) => b.code)).toEqual(['inbox-unresolved']);
    expect(codeOf(() => approvePlan(plan, plan.planHash, clock))).toBe('PLAN_NOT_APPROVABLE');
    const edited = applyEdits(plan, [
      {
        kind: 'inbox-assign',
        target: { itemIds: [one?.itemId ?? ''] },
        to: { kind: 'accept-proposal' },
      },
    ]);
    expect(edited.planHash).not.toBe(plan.planHash);
    expect(edited.revision).toBe(1);
    expect(edited.approvable).toBe(true);
    expect(edited.items.find((i) => i.name === 'DSC0001.ARW')?.targets[0]?.relPath).toBe(
      `${FOLDER}/Photos/Day 00 - 30.10.2026/20261030_090000_A6400_DSC0001.ARW`,
    );
    const unsorted = applyEdits(plan, [
      { kind: 'inbox-assign', target: { itemIds: [one?.itemId ?? ''] }, to: { kind: 'unsorted' } },
    ]);
    expect(unsorted.items.find((i) => i.name === 'DSC0001.ARW')?.targets[0]?.relPath).toBe(
      `${FOLDER}/Photos/Unsorted/20261030_090000_A6400_DSC0001.ARW`,
    );
  });

  it('edits: exclude, camera label, camera clock (recompute)', async () => {
    const plan = await buildPlan(input(), deps());
    const id = plan.items.find((i) => i.name === 'DSC0001.ARW')?.itemId ?? '';
    const key = plan.cameras[0]?.cameraKey ?? '';
    const next = applyEdits(plan, [
      { kind: 'exclude', target: { itemIds: [id] } },
      { kind: 'set-camera-label', cameraKey: key, label: 'B-CAM' },
      { kind: 'set-camera-clock', cameraKey: key, offsetMinutes: 0, source: 'user' },
    ]);
    expect(next.items.find((i) => i.itemId === id)).toMatchObject({
      action: 'excluded',
      excludeReason: 'user-excluded',
    });
    const two = next.items.find((i) => i.name === 'DSC0002.ARW');
    // The embedded +02:00 is overridden by the declared clock (UTC): 10:30 UTC = 12:30 in Bucharest.
    expect(two?.targets[0]?.relPath).toBe(`${DAY1}/20261102_123000_B-CAM_DSC0002.ARW`);
    expect(next.accounting.total.closes).toBe(true);
    expect(() =>
      applyEdits(plan, [{ kind: 'set-camera-label', cameraKey: key, label: 'bad label' }]),
    ).toThrow();
  });
});

describe('freeze, revalidate, copy input', () => {
  it('approves only the hash shown, freezes, revalidates and expires', async () => {
    const plan = await buildPlan(input(), deps());
    expect(codeOf(() => approvePlan(plan, '0'.repeat(64), clock))).toBe('PLAN_HASH_MISMATCH');
    const frozen = approvePlan(plan, plan.planHash, clock);
    expect(Object.isFrozen(frozen) && Object.isFrozen(frozen.items[0])).toBe(true);
    expect(frozen.approval.planHash).toBe(plan.planHash);
    expect('basis' in frozen).toBe(false);

    const facts = await collectSourceFacts('card-1', card);
    expect(revalidate(frozen, { sources: [facts], destinations: [destInfo()] })).toEqual({
      status: 'ok',
    });
    const low = revalidate(frozen, {
      sources: [facts],
      destinations: [destInfo({ freeBytes: 1 })],
    });
    expect(low.status === 'expired' && low.reasons.map((r) => r.code)).toEqual([
      'insufficient-space',
    ]);

    await put(card, 'DCIM/100MSDCF/DSC0003.ARW', 'new');
    const changed = revalidate(frozen, {
      sources: [await collectSourceFacts('card-1', card)],
      destinations: [destInfo({ destinationId: 'drive-b' })],
    });
    expect(changed.status === 'expired' && changed.reasons.map((r) => r.code).sort()).toEqual([
      'destination-added',
      'destination-missing',
      'source-changed',
    ]);

    const copy = toCopyPlanInput(frozen);
    expect(copy).toMatchObject({ planId: plan.planId, planHash: plan.planHash, mode: 'auto' });
    expect(copy.items).toHaveLength(3);
    expect(copy.items[0]?.targets[0]).toMatchObject({ destinationId: 'drive-a', destRoot: dest });
    expect(copy.destinations[0]).toMatchObject({ physicalDiskKey: 'disk-a', deviceKind: 'ssd' });
    try {
      toCopyPlanInput({
        ...frozen,
        approval: { ...frozen.approval, planHash: 'x' as typeof plan.planHash },
      });
      expect.unreachable();
    } catch (e) {
      expect(isDitError(e, 'PLAN_NOT_APPROVABLE')).toBe(true);
    }
  });
});

const repoRoot = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '../../../..');
const samples = [
  nodePath.join(repoRoot, 'fixtures/samples'),
  nodePath.resolve(repoRoot, '../../../fixtures/samples'),
].find((p) => existsSync(p));

describe.skipIf(samples === undefined)('real ARW samples (read-only)', () => {
  it('plans 169 A6400 photos into a temp destination; accounting closes', async () => {
    const reader = new MetadataReader();
    try {
      const plan = await buildPlan(
        {
          project: project({ name: 'Samples', startDate: '2024-01-01', endDate: null }),
          sources: [
            {
              sourceId: 'samples',
              kind: 'folder',
              root: samples ?? '',
              label: null,
              cardId: null,
              generation: null,
              fingerprint: null,
            },
          ],
          destinations: [destInfo({ freeBytes: 1024 ** 4 })],
        },
        deps({ metadata: reader }),
      );
      const photos = plan.items.filter((i) => i.category === 'photo');
      expect(photos).toHaveLength(169);
      expect(plan.accounting.total.closes).toBe(true);
      expect(plan.cameras.map((c) => c.label)).toEqual(['A6400']);
      const placed = photos.filter((i) => i.day !== null || i.inbox !== null);
      expect(placed).toHaveLength(169);
      expect(photos.every((i) => i.time?.utc !== null)).toBe(true);
    } finally {
      await reader.end();
    }
  }, 120_000);
});
