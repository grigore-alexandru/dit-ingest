/* eslint-disable @typescript-eslint/no-non-null-assertion -- test assertions on known-present values */
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import type { DriveId, ProjectId, WriteGuard } from '@dit/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordVerifiedCopy } from './records.js';
import { createFakeClock } from '../clock/index.js';
import { xxh128Hex } from '../hash/index.js';
import { readHistory } from '../mhl/index.js';
import { DriveRegistry } from '../registry/index.js';
import { verifyAgainstManifest } from '../verify/index.js';
import {
  approve,
  executeRename,
  executeSync,
  proposeRename,
  proposeSync,
  renameApprovable,
  syncApprovable,
  type CopyPlanInput,
  type CopyRunResult,
} from './index.js';

const T0 = Date.UTC(2026, 10, 9, 12, 0, 0);
const PID = '11111111-2222-4333-8444-555555555555' as ProjectId;
const SSD = 'drive-ssd' as DriveId;
const HDD = 'drive-hdd' as DriveId;
const creator = { tool: 'DIT Ingest', version: '0.0.0', hostname: 'test' };
const guard: WriteGuard = { assertWritable: () => undefined };
const REL = 'Projects/Trip';

let tmp: string;
let clock: ReturnType<typeof createFakeClock>;
let regs: DriveRegistry[];

const put = async (root: string, rel: string, content: string): Promise<void> => {
  const p = nodePath.join(root, rel);
  await fs.mkdir(nodePath.dirname(p), { recursive: true });
  await fs.writeFile(p, content);
};
const proj = (d: DriveId): string => nodePath.join(tmp, d, REL);

async function runCopy(input: CopyPlanInput): Promise<CopyRunResult> {
  const out: CopyRunResult = { verified: [], failed: [] };
  for (const it of input.items) {
    for (const t of it.targets) {
      const dst = nodePath.join(t.destRoot, t.relPath);
      await fs.mkdir(nodePath.dirname(dst), { recursive: true });
      await fs.copyFile(it.sourceAbsPath, dst, constants.COPYFILE_EXCL);
      await fs.utimes(dst, new Date(it.mtimeMs), new Date(it.mtimeMs));
      out.verified.push({
        itemId: it.itemId,
        destinationId: t.destinationId,
        relPath: t.relPath,
        xxh128: xxh128Hex(await fs.readFile(dst)),
        sizeBytes: it.sizeBytes,
        verifiedAtUtc: clock.nowUtcIso(),
        sourceRelPath: it.sourceRelPath,
        collisionSuffixed: false,
        cacheBypassed: true,
      });
    }
  }
  return out;
}

function side(driveId: DriveId) {
  const driveRoot = nodePath.join(tmp, driveId);
  const registry = DriveRegistry.open({ driveRoot, driveId, isNetwork: false, guard, clock });
  regs.push(registry);
  return {
    driveId,
    role: driveId === SSD ? ('master' as const) : ('backup' as const),
    driveRoot,
    projectRelPath: REL,
    registry,
    physicalDiskKey: driveId,
    deviceKind: 'ssd',
  };
}

/** Syncs SSD → HDD so the HDD copy has registry rows and an MHL chain. */
async function seedReplica(): Promise<void> {
  const master = side(SSD);
  const replica = side(HDD);
  const prep = await proposeSync({ projectId: PID, master, replica, clock });
  const token = approve(
    syncApprovable(prep.proposal),
    prep.proposal.actions.map((a) => a.actionId),
    clock,
  );
  await executeSync(prep, token, {
    master,
    replica,
    runCopy,
    guard,
    clock,
    sessionId: 's1',
    creator,
  });
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-rename-'));
  clock = createFakeClock(T0);
  regs = [];
  await put(proj(SSD), '_DIT/project.json', JSON.stringify({ projectId: PID }));
  await put(proj(SSD), 'Videos/Day 01/C0001.MP4', 'alpha');
  await put(proj(SSD), 'Videos/Day 01/C0001M01.XML', 'alpha-meta');
  await put(proj(SSD), 'Photos/Day 01/b.arw', 'bravo');
  await fs.mkdir(nodePath.join(tmp, HDD, 'Projects'), { recursive: true });
  await seedReplica();
});
afterEach(async () => {
  for (const r of regs) r.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const input = (renames: { from: string; to: string }[]) => ({
  projectRoot: proj(HDD),
  renames,
});

describe('renaming files that are already ingested', () => {
  const renames = [
    { from: 'Videos/Day 01/C0001.MP4', to: 'Videos/Day 01/20261101_235348_ZV-E10_C0001.MP4' },
    { from: 'Videos/Day 01/C0001M01.XML', to: 'Videos/Day 01/20261101_235348_ZV-E10_C0001M01.XML' },
  ];

  it('moves the files, updates the registry and appends an MHL rename generation', async () => {
    const prop = await proposeRename(input(renames));
    expect(prop.renames).toEqual(renames);
    const s = side(HDD);
    const check = () =>
      verifyAgainstManifest(proj(HDD), {
        cold: false,
        registry: { registry: s.registry, driveId: HDD, projectRelPath: REL },
        clock,
      });
    const before = (await check()).issues;
    const token = approve(renameApprovable(prop), ['rename'], clock);
    const res = await executeRename(prop, token, {
      projectRoot: proj(HDD),
      projectRelPath: REL,
      driveId: HDD,
      registry: s.registry,
      guard,
      clock,
      creator,
    });
    expect(res.failed).toEqual([]);
    expect(res.done).toHaveLength(2);
    expect(await fs.readFile(nodePath.join(proj(HDD), renames[0]!.to), 'utf8')).toBe('alpha');
    await expect(fs.access(nodePath.join(proj(HDD), renames[0]!.from))).rejects.toThrow();

    const history = await readHistory(proj(HDD));
    const last = history.generations[history.generations.length - 1]!;
    expect(last.entries.map((e) => [e.path, e.previousPath])).toEqual(
      renames.map((r) => [r.to, r.from]),
    );
    // Renaming must not add problems: whatever the fixture already reports is unchanged.
    expect((await check()).issues).toEqual(before);
  });

  it('also renames files known only to the registry (adopted, no MHL entry)', async () => {
    // A file that was already on the drive when the project was ingested: registry row, no MHL entry.
    await put(proj(HDD), 'Videos/Day 02/C0002.MP4', 'charlie');
    const s = side(HDD);
    recordVerifiedCopy(
      s.registry,
      HDD,
      `${REL}/Videos/Day 02/C0002.MP4`,
      xxh128Hex(Buffer.from('charlie')),
      7,
      {
        reg: null,
        driveId: SSD,
        rel: 'Videos/Day 02/C0002.MP4',
      },
    );
    const r = [
      { from: 'Videos/Day 02/C0002.MP4', to: 'Videos/Day 02/20261102_100000_ZV-E10_C0002.MP4' },
    ];
    const prop = await proposeRename({
      projectRoot: proj(HDD),
      renames: r,
      registry: { registry: s.registry, driveId: HDD, projectRelPath: REL },
    });
    const res = await executeRename(prop, approve(renameApprovable(prop), ['rename'], clock), {
      projectRoot: proj(HDD),
      projectRelPath: REL,
      driveId: HDD,
      registry: s.registry,
      guard,
      clock,
      creator,
    });
    expect(res.failed).toEqual([]);
    expect(res.done).toEqual(r);
    expect(s.registry.files.findOccupant(HDD, `${REL}/${r[0]!.to}`)?.file.hash).toBe(
      xxh128Hex(Buffer.from('charlie')),
    );
    expect(s.registry.files.findOccupant(HDD, `${REL}/${r[0]!.from}`)).toBeFalsy();
  });

  it('refuses a target that exists, a missing source and a duplicate target', async () => {
    await expect(
      proposeRename(input([{ from: 'Videos/Day 01/C0001.MP4', to: 'Photos/Day 01/b.arw' }])),
    ).rejects.toMatchObject({ code: 'NAME_COLLISION' });
    await expect(
      proposeRename(input([{ from: 'Videos/missing.mp4', to: 'Videos/x.mp4' }])),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      proposeRename(
        input([
          { from: 'Videos/Day 01/C0001.MP4', to: 'Videos/same.mp4' },
          { from: 'Photos/Day 01/b.arw', to: 'Videos/SAME.mp4' },
        ]),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      proposeRename(input([{ from: 'Videos/Day 01/C0001.MP4', to: '../escape.mp4' }])),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('needs the approval of exactly this proposal', async () => {
    const prop = await proposeRename(input(renames));
    const other = await proposeRename(input([renames[0]!]));
    const s = side(HDD);
    const deps = {
      projectRoot: proj(HDD),
      projectRelPath: REL,
      driveId: HDD,
      registry: s.registry,
      guard,
      clock,
      creator,
    };
    await expect(executeRename(prop, null, deps)).rejects.toMatchObject({
      code: 'PLAN_NOT_APPROVABLE',
    });
    const wrong = approve(renameApprovable(other), ['rename'], clock);
    await expect(executeRename(prop, wrong, deps)).rejects.toMatchObject({
      code: 'PLAN_NOT_APPROVABLE',
    });
    await expect(fs.access(nodePath.join(proj(HDD), renames[0]!.from))).resolves.toBeUndefined();
  });
});
