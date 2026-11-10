/* eslint-disable @typescript-eslint/no-non-null-assertion -- test assertions on known-present values */
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import type { DriveId, ProjectId, WriteGuard } from '@dit/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeClock } from '../clock/index.js';
import { xxh128Hex } from '../hash/index.js';
import { readHistory } from '../mhl/index.js';
import { DriveRegistry } from '../registry/index.js';
import { verifyAgainstManifest } from '../verify/index.js';
import {
  approve,
  executeSync,
  listQuarantine,
  proposePurge,
  proposeSync,
  purgeApprovable,
  purgeQuarantine,
  syncApprovable,
  type CopyPlanInput,
  type CopyRunResult,
  type SyncSideInput,
} from './index.js';

const T0 = Date.UTC(2026, 10, 9, 12, 0, 0);
const DAY = 86_400_000;
const PID = '11111111-2222-4333-8444-555555555555' as ProjectId;
const SSD = 'drive-ssd' as DriveId;
const HDD = 'drive-hdd' as DriveId;
const creator = { tool: 'DIT Ingest', version: '0.0.0', hostname: 'test' };
const guard: WriteGuard = { assertWritable: () => undefined };

let tmp: string;
let clock: ReturnType<typeof createFakeClock>;
let regs: DriveRegistry[];
let copied: number;

async function put(root: string, rel: string, content: string): Promise<void> {
  const p = nodePath.join(root, rel);
  await fs.mkdir(nodePath.dirname(p), { recursive: true });
  await fs.writeFile(p, content);
}

/** Stand-in for the copy engine: no-replace copy, mtime preserved, independent re-read hash. */
async function runCopy(input: CopyPlanInput): Promise<CopyRunResult> {
  const out: CopyRunResult = { verified: [], failed: [] };
  for (const it of input.items) {
    for (const t of it.targets) {
      const dst = nodePath.join(t.destRoot, t.relPath);
      await fs.mkdir(nodePath.dirname(dst), { recursive: true });
      await fs.copyFile(it.sourceAbsPath, dst, constants.COPYFILE_EXCL);
      await fs.utimes(dst, new Date(it.mtimeMs), new Date(it.mtimeMs));
      copied++;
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

function side(driveId: DriveId, connected = true): SyncSideInput {
  const driveRoot = nodePath.join(tmp, driveId);
  const registry = DriveRegistry.open({ driveRoot, driveId, isNetwork: false, guard, clock });
  regs.push(registry);
  return {
    driveId,
    role: driveId === SSD ? 'master' : 'backup',
    driveRoot: connected ? driveRoot : null,
    projectRelPath: 'Projects/Trip',
    registry,
    physicalDiskKey: driveId,
    deviceKind: driveId === SSD ? 'ssd' : 'hdd',
  };
}

const proj = (d: DriveId): string => nodePath.join(tmp, d, 'Projects/Trip');

async function syncAll(approveAll = true) {
  const master = side(SSD);
  const replica = side(HDD);
  const prep = await proposeSync({ projectId: PID, master, replica, clock });
  const ids = approveAll ? prep.proposal.actions.map((a) => a.actionId) : [];
  if (ids.length === 0) return { prep, res: null };
  const token = approve(syncApprovable(prep.proposal), ids, clock);
  const res = await executeSync(prep, token, {
    master,
    replica,
    runCopy,
    guard,
    clock,
    sessionId: 's1',
    creator,
  });
  return { prep, res };
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-sync-'));
  clock = createFakeClock(T0);
  regs = [];
  copied = 0;
  await put(proj(SSD), '_DIT/project.json', JSON.stringify({ projectId: PID }));
  await put(proj(SSD), 'Videos/Day 01/a.mov', 'alpha');
  await put(proj(SSD), 'Photos/Day 01/b.arw', 'bravo');
  await put(proj(SSD), 'CacheClip/x.cache', 'cache');
  await fs.mkdir(nodePath.join(tmp, HDD, 'Projects'), { recursive: true });
});
afterEach(async () => {
  for (const r of regs) r.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('sync SSD ↔ HDD', () => {
  it('new files are copied with verification; Resolve cache excluded; then in-sync', async () => {
    const { prep, res } = await syncAll();
    expect(prep.proposal.actions.map((a) => [a.kind, a.relPath])).toEqual([
      ['copy-new', 'Photos/Day 01/b.arw'],
      ['copy-new', 'Videos/Day 01/a.mov'],
      ['copy-new', '_DIT/project.json'],
    ]);
    expect(prep.proposal.excluded.map((e) => e.pattern)).toEqual(['CacheClip']);
    expect(res!.results.every((r) => r.outcome === 'done')).toBe(true);
    expect(await fs.readFile(nodePath.join(proj(HDD), 'Videos/Day 01/a.mov'), 'utf8')).toBe(
      'alpha',
    );
    expect(res!.replica.status).toBe('in-sync');
    const again = await syncAll(false);
    expect(again.prep.proposal.state).toBe('in-sync');
  });

  it('a move on the master is a move on the replica (no recopy) and MHL stays verifiable', async () => {
    await syncAll();
    copied = 0;
    await fs.mkdir(nodePath.join(proj(SSD), 'Videos/Day 02'));
    await fs.rename(
      nodePath.join(proj(SSD), 'Videos/Day 01/a.mov'),
      nodePath.join(proj(SSD), 'Videos/Day 02/a.mov'),
    );
    const { prep, res } = await syncAll();
    expect(prep.proposal.actions.map((a) => [a.kind, a.previousRelPath, a.relPath])).toEqual([
      ['move', 'Videos/Day 01/a.mov', 'Videos/Day 02/a.mov'],
    ]);
    expect(copied).toBe(0);
    expect(res!.results[0]!.outcome).toBe('done');
    expect(await fs.readFile(nodePath.join(proj(HDD), 'Videos/Day 02/a.mov'), 'utf8')).toBe(
      'alpha',
    );
    for (const d of [SSD, HDD]) {
      const h = await readHistory(proj(d));
      const moved = h.generations.at(-1)!.entries.find((e) => e.path === 'Videos/Day 02/a.mov')!;
      expect(moved.previousPath).toBe('Videos/Day 01/a.mov');
      const v = await verifyAgainstManifest(proj(d), { cold: false });
      expect(v.issues.filter((i) => !i.relPath.startsWith('CacheClip/'))).toEqual([]);
    }
  });

  it('a project folder rename is recognized by UUID and the replica folder renamed', async () => {
    await syncAll();
    await fs.rename(proj(SSD), nodePath.join(tmp, SSD, 'Projects/Trip SF'));
    const master = { ...side(SSD), projectRelPath: 'Projects/Trip SF' };
    const replica = side(HDD);
    const prep = await proposeSync({ projectId: PID, master, replica, clock });
    expect(prep.proposal.actions.map((a) => a.kind)).toEqual(['rename-project']);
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
      sessionId: 's',
      creator,
    });
    expect(
      await fs.readFile(nodePath.join(tmp, HDD, 'Projects/Trip SF/Videos/Day 01/a.mov'), 'utf8'),
    ).toBe('alpha');
  });

  it('modified on master: copied, old version kept in _DIT/Versions', async () => {
    await syncAll();
    await put(proj(SSD), 'Photos/Day 01/b.arw', 'bravo-2');
    await fs.utimes(
      nodePath.join(proj(SSD), 'Photos/Day 01/b.arw'),
      new Date(T0 + 5000),
      new Date(T0 + 5000),
    );
    const { prep } = await syncAll();
    expect(prep.proposal.actions.map((a) => a.kind)).toEqual(['copy-modified']);
    expect(await fs.readFile(nodePath.join(proj(HDD), 'Photos/Day 01/b.arw'), 'utf8')).toBe(
      'bravo-2',
    );
    expect(
      await fs.readFile(
        nodePath.join(proj(HDD), '_DIT/Versions/2026-11-09/Photos/Day 01/b.arw'),
        'utf8',
      ),
    ).toBe('bravo');
  });

  it('modified on both: conflict, both versions kept', async () => {
    await syncAll();
    await put(proj(SSD), 'Photos/Day 01/b.arw', 'master-version');
    await put(proj(HDD), 'Photos/Day 01/b.arw', 'replica-version');
    const { prep } = await syncAll();
    expect(prep.proposal.actions.map((a) => a.kind)).toEqual(['conflict']);
    expect(prep.proposal.replica.status).toBe('divergent');
    for (const d of [SSD, HDD]) {
      expect(await fs.readFile(nodePath.join(proj(d), 'Photos/Day 01/b.arw'), 'utf8')).toBe(
        'master-version',
      );
      expect(
        await fs.readFile(nodePath.join(proj(d), 'Photos/Day 01/b_conflict-drive-hd.arw'), 'utf8'),
      ).toBe('replica-version');
    }
  });

  it('deleted on master: proposal only; approved → quarantine with 30-day retention; purge only after retention with approval', async () => {
    await syncAll();
    await fs.rm(nodePath.join(proj(SSD), 'Photos/Day 01/b.arw'));
    const master = side(SSD);
    const replica = side(HDD);
    const prep = await proposeSync({ projectId: PID, master, replica, clock });
    expect(prep.proposal.actions.map((a) => [a.kind, a.requiresApproval])).toEqual([
      ['delete', true],
    ]);
    await expect(
      executeSync(prep, null, { master, replica, runCopy, guard, clock, sessionId: 's', creator }),
    ).rejects.toMatchObject({ code: 'PLAN_NOT_APPROVABLE' });
    expect(await fs.readFile(nodePath.join(proj(HDD), 'Photos/Day 01/b.arw'), 'utf8')).toBe(
      'bravo',
    );

    const token = approve(
      syncApprovable(prep.proposal),
      [prep.proposal.actions[0]!.actionId],
      clock,
    );
    await executeSync(prep, token, {
      master,
      replica,
      runCopy,
      guard,
      clock,
      sessionId: 's',
      creator,
    });
    const q = await listQuarantine(nodePath.join(tmp, HDD));
    expect(q).toHaveLength(1);
    expect(q[0]!.quarantineRelPath).toBe(
      '_DIT/Quarantine/2026-11-09/Projects/Trip/Photos/Day 01/b.arw',
    );
    expect(Date.parse(q[0]!.purgeAfterUtc) - Date.parse(q[0]!.quarantinedAtUtc)).toBe(30 * DAY);
    const qAbs = nodePath.join(tmp, HDD, q[0]!.quarantineRelPath);
    expect(await fs.readFile(qAbs, 'utf8')).toBe('bravo');

    expect((await proposePurge(nodePath.join(tmp, HDD), clock)).entries).toHaveLength(0);
    clock.advance(30 * DAY);
    const purge = await proposePurge(nodePath.join(tmp, HDD), clock);
    expect(purge.entries).toHaveLength(1);
    await expect(
      purgeQuarantine({
        driveRoot: nodePath.join(tmp, HDD),
        proposal: purge,
        token: null,
        guard,
        clock,
      }),
    ).rejects.toMatchObject({ code: 'PLAN_NOT_APPROVABLE' });
    const ptoken = approve(purgeApprovable(purge), [purge.entries[0]!.entryId], clock);
    const r = await purgeQuarantine({
      driveRoot: nodePath.join(tmp, HDD),
      proposal: purge,
      token: ptoken,
      guard,
      clock,
    });
    expect(r.purged).toHaveLength(1);
    await expect(fs.access(qAbs)).rejects.toThrow();
    expect((await listQuarantine(nodePath.join(tmp, HDD)))[0]!.purgedAtUtc).not.toBeNull();
  });

  it('missing on replica → restore proposal; only one drive connected → pending', async () => {
    await syncAll();
    await fs.rm(nodePath.join(proj(HDD), 'Videos/Day 01/a.mov'));
    const { prep } = await syncAll(false);
    expect(prep.proposal.actions.map((a) => a.kind)).toEqual(['restore-missing']);
    const pending = await proposeSync({
      projectId: PID,
      master: side(SSD),
      replica: side(HDD, false),
      clock,
    });
    expect(pending.proposal).toMatchObject({
      state: 'pending',
      pendingReason: 'replica-not-connected',
      actions: [],
    });
  });

  it('a changed approved proposal is refused', async () => {
    const master = side(SSD);
    const replica = side(HDD);
    const prep = await proposeSync({ projectId: PID, master, replica, clock });
    const token = approve(
      syncApprovable(prep.proposal),
      [prep.proposal.actions[0]!.actionId],
      clock,
    );
    prep.proposal.actions[0]!.relPath = 'evil.mov';
    await expect(
      executeSync(prep, token, { master, replica, runCopy, guard, clock, sessionId: 's', creator }),
    ).rejects.toMatchObject({ code: 'PLAN_HASH_MISMATCH' });
  });
});
