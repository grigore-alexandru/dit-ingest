import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import type { VolumeInfo } from '@dit/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveAppPaths } from '../config/index.js';
import { createLogger } from '../log/index.js';
import type { PlatformProvider } from '../platform/index.js';
import {
  App,
  approveRename,
  approveSync,
  eject,
  proposeRename,
  proposeSync,
  startIngest,
} from './index.js';

// "Safe to format" (G7) must survive an engine restart and must never be claimed for files that are not on
// two physical drives right now. Real engine, real files in a temp folder; only the OS volume list is faked.

const SHOT = new Date('2026-11-02T20:00:00.000Z');

let tmp = '';
let card = '';
let drives: string[] = [];
let attached: VolumeInfo[] = [];
let app: App | null = null;

function volume(key: string, mountPath: string, kind: 'sd-card' | 'ssd'): VolumeInfo {
  return {
    volumeKey: key,
    mountPath,
    label: key,
    fsType: 'exfat',
    fsTypeRaw: 'exfat',
    volumeUuid: `UUID-${key}`,
    volumeSerial: null,
    capacityBytes: 1e12,
    freeBytes: 5e11,
    readOnly: false,
    removable: true,
    internal: false,
    kind,
    physicalDiskKey: `disk:${key}`,
    busProtocol: 'USB',
    isDiskImage: false,
    isNetwork: false,
  };
}

const provider: PlatformProvider = {
  listVolumes: () => Promise.resolve(attached),
  watchVolumes: () => ({ close: () => undefined }),
  eject: () => Promise.resolve(),
  preventSleep: () => ({ release: () => undefined }),
  machineKind: () => Promise.resolve('laptop'),
};

function shoot(name: string, bytes = 4096): void {
  const p = nodePath.join(card, 'DCIM', '100MSDCF', name);
  fs.writeFileSync(p, randomBytes(bytes));
  fs.utimesSync(p, SHOT, SHOT);
}

async function boot(): Promise<App> {
  const paths = resolveAppPaths({ env: { DIT_DATA_DIR: nodePath.join(tmp, 'data') } });
  app = await App.create({
    paths,
    provider,
    logger: createLogger({ paths, destination: 'memory' }),
    notifier: { notify: () => Promise.resolve() },
  });
  return app;
}

async function restart(): Promise<App> {
  await app?.close();
  return boot();
}

const scanCard = (a: App) => a.scan(['card'], undefined);

async function cardState(a: App): Promise<string | undefined> {
  return (await a.sources()).find((s) => s.volume.volumeKey === 'card')?.card?.health;
}

async function finished(a: App, jobId: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const state = a.apiJob(jobId).state;
    if (state === 'completed') return;
    if (state === 'failed' || state === 'cancelled') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`job did not complete: ${a.apiJob(jobId).error ?? a.apiJob(jobId).state}`);
}

async function run(a: App, projectId: string, driveIds: string[]): Promise<void> {
  const plan = await a.buildPlan({ projectId, sources: ['card'], destinations: driveIds });
  a.approvePlan(plan.planId, plan.planHash);
  await finished(a, (await startIngest(a, plan.planId)).jobId);
}

/** Plans and copies the card to the first `copies` drives, then waits for the job to end. */
async function ingest(a: App, copies: number): Promise<void> {
  const ids: string[] = [];
  for (const [i, d] of drives.slice(0, copies).entries())
    ids.push((await a.addDestination(d, `Drive ${String(i + 1)}`)).driveId ?? '');
  await scanCard(a);
  const project = await a.createProject({
    templateId: 'trip',
    template: 'trip',
    name: 'Test',
    startDate: '2026-11-02',
    zones: [{ zone: 'America/Los_Angeles', fromUtc: null }],
  });
  await run(a, project.settings.projectId, ids);
}

/** A later copy of the same card into the existing project, on the first drive only. */
async function ingestToFirstDrive(a: App): Promise<string> {
  const [project] = await a.listProjects();
  const first = (await a.destRuntimes()).find((d) => d.root === drives[0]);
  if (project === undefined || first === undefined) throw new Error('no project to add to');
  await scanCard(a);
  await run(a, project.settings.projectId, [first.driveId]);
  return project.settings.projectId;
}

async function syncProject(a: App, projectId: string): Promise<void> {
  const proposal = await proposeSync(a, projectId);
  const job = approveSync(a, proposal.proposalId, {
    proposalHash: proposal.proposalHash,
    actionIds: proposal.actions.filter((x) => x.selectedByDefault).map((x) => x.actionId),
  });
  await finished(a, job.jobId);
}

function copiesOnDrive(root: string, name: string): string[] {
  return (fs.readdirSync(root, { recursive: true }) as string[])
    .filter((p) => p.endsWith(name) && !nodePath.basename(p).startsWith('._'))
    .map((p) => nodePath.join(root, p));
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-health-')));
  card = nodePath.join(tmp, 'card');
  fs.mkdirSync(nodePath.join(card, 'DCIM', '100MSDCF'), { recursive: true });
  drives = ['ssd-a', 'ssd-b'].map((n) => nodePath.join(tmp, n));
  for (const d of drives) fs.mkdirSync(d);
  attached = [
    volume('card', card, 'sd-card'),
    volume('ssd-a', drives[0] ?? '', 'ssd'),
    volume('ssd-b', drives[1] ?? '', 'ssd'),
  ];
  shoot('DSC00001.JPG');
  shoot('DSC00002.JPG');
});

afterEach(async () => {
  await app?.close();
  app = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Each case runs a real ingest, so allow for a loaded machine.
describe('card health across engine restarts', { timeout: 30_000 }, () => {
  it('stays single-copy, with the single-copy warning, after a restart', async () => {
    await ingest(await boot(), 1);

    const a = await restart();
    await scanCard(a);

    expect(await cardState(a)).toBe('single-copy');
    expect((await a.status()).singleCopy.files).toBe(2);
    expect(a.registryCards().cards[0]?.verifiedCopies).toBe(1);
  });

  it('stays safe to format after a restart when both copies are still there', async () => {
    await ingest(await boot(), 2);

    const a = await restart();
    await scanCard(a);

    expect(await cardState(a)).toBe('safe-to-format');
    expect((await a.status()).singleCopy.files).toBe(0);
    await expect(eject(a, 'card', false)).resolves.toMatchObject({ ejected: true });
  });

  it('is not safe after a restart when a copy has since been deleted', async () => {
    await ingest(await boot(), 2);
    const [copy] = copiesOnDrive(drives[1] ?? '', 'DSC00002.JPG');
    fs.rmSync(copy ?? '');

    const a = await restart();
    await scanCard(a);

    expect(await cardState(a)).toBe('single-copy');
    await expect(eject(a, 'card', false)).rejects.toMatchObject({ code: 'NOT_SAFE_TO_EJECT' });
  });

  it('is not safe after a restart when a backup drive is not connected', async () => {
    await ingest(await boot(), 2);
    attached = attached.filter((v) => v.volumeKey !== 'ssd-b');

    const a = await restart();
    await scanCard(a);

    expect(await cardState(a)).toBe('single-copy');
  });

  it('is not safe once the card holds a shot that was never copied', async () => {
    const a = await boot();
    await ingest(a, 2);
    expect(await cardState(a)).toBe('safe-to-format');

    shoot('DSC00003.JPG');
    await scanCard(a);

    expect(await cardState(a)).toBe('incomplete');
    await expect(eject(a, 'card', false)).rejects.toMatchObject({ code: 'NOT_SAFE_TO_EJECT' });
  });

  it('does not claim safe to format before the card has been read again', async () => {
    await ingest(await boot(), 2);

    const a = await restart();

    expect(a.registryCards().cards[0]?.health).not.toBe('safe-to-format');
  });

  it('reads the card itself before allowing an eject after a restart', async () => {
    await ingest(await boot(), 2);

    const a = await restart();

    await expect(eject(a, 'card', false)).resolves.toMatchObject({ ejected: true });
  });

  it('refuses an eject when the card changed since it was last read', async () => {
    const a = await boot();
    await ingest(a, 2);
    shoot('DSC00003.JPG');

    await expect(eject(a, 'card', false)).rejects.toMatchObject({ code: 'NOT_SAFE_TO_EJECT' });
  });

  it('forgets what a card held once a card is inserted again, until it is read', async () => {
    const a = await boot();
    await ingest(a, 2);
    const [cardVolume] = attached;
    if (cardVolume === undefined) throw new Error('no card volume');

    attached = attached.filter((v) => v.volumeKey !== 'card');
    await a.devices.refresh();
    shoot('DSC00003.JPG');
    attached = [cardVolume, ...attached];
    await a.devices.refresh();
    await new Promise((r) => setTimeout(r, 50)); // device events are handled asynchronously

    expect(a.registryCards().cards[0]?.health).not.toBe('safe-to-format');
    await expect(eject(a, 'card', false)).rejects.toMatchObject({ code: 'NOT_SAFE_TO_EJECT' });
  });

  it('follows a copy that was renamed by the engine', async () => {
    const first = await boot();
    await ingest(first, 2);
    const [project] = await first.listProjects();
    const backup = (await first.destRuntimes()).find((d) => d.root === drives[1]);
    if (project === undefined || backup === undefined) throw new Error('ingest left no project');
    const folder = nodePath.join(backup.root, first.projectFolderName(project.settings));
    const [copy] = copiesOnDrive(folder, 'DSC00001.JPG');
    const from = nodePath
      .relative(folder, copy ?? '')
      .split(nodePath.sep)
      .join('/');
    const proposal = await proposeRename(first, {
      projectId: project.settings.projectId,
      driveId: backup.driveId,
      renames: [{ from, to: from.replace('DSC00001', 'Renamed_DSC00001') }],
    });
    await approveRename(first, proposal.proposalId, { proposalHash: proposal.proposalHash });

    const a = await restart();
    await scanCard(a);

    expect(await cardState(a)).toBe('safe-to-format');
  });

  it('counts a backup made by Sync, before and after a restart', async () => {
    const a = await boot();
    await ingest(a, 2);
    shoot('DSC00003.JPG');
    const projectId = await ingestToFirstDrive(a);
    expect(await cardState(a)).toBe('single-copy');

    await syncProject(a, projectId);

    expect(await cardState(a)).toBe('safe-to-format');
    expect((await a.status()).singleCopy.files).toBe(0);

    const b = await restart();
    await scanCard(b);

    expect(await cardState(b)).toBe('safe-to-format');
    expect((await b.status()).singleCopy.files).toBe(0);
  });

  it('stops counting a Sync backup once it is gone from the drive', async () => {
    const a = await boot();
    await ingest(a, 2);
    shoot('DSC00003.JPG');
    await syncProject(a, await ingestToFirstDrive(a));
    const [copy] = copiesOnDrive(drives[1] ?? '', 'DSC00003.JPG');
    fs.rmSync(copy ?? '');

    const b = await restart();
    await scanCard(b);

    expect(await cardState(b)).toBe('single-copy');
  });

  it('is safe once the same card is copied again to a second drive', async () => {
    const a = await boot();
    await ingest(a, 1);
    const second = (await a.addDestination(drives[1] ?? '', 'Drive 2')).driveId ?? '';
    const [project] = await a.listProjects();
    const first = (await a.destRuntimes()).find((d) => d.root === drives[0]);

    await run(a, project?.settings.projectId ?? '', [first?.driveId ?? '', second]);
    await scanCard(a);

    expect(await cardState(a)).toBe('safe-to-format');
  });
});
