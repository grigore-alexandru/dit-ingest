import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import type { DeviceKind, VolumeInfo } from '@dit/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlatformProvider } from '../platform/types.js';
import {
  assignRole,
  cameraFoldersOf,
  createDeviceService,
  type DeviceEvent,
} from './device-service.js';
import { createDriveFile } from './drive-file.js';
import { createMemoryIdentityStore } from './identity-store.js';
import { createWriteGuard } from './write-guard.js';

const hashHex = (d: Uint8Array): string =>
  createHash('sha256').update(d).digest('hex').slice(0, 32);

function vol(
  key: string,
  mountPath: string,
  kind: DeviceKind,
  extra: Partial<VolumeInfo> = {},
): VolumeInfo {
  return {
    volumeKey: key,
    mountPath,
    label: key,
    fsType: 'exfat',
    fsTypeRaw: 'exfat',
    volumeUuid: `UUID-${key}`,
    volumeSerial: null,
    capacityBytes: 1e9,
    freeBytes: 5e8,
    readOnly: false,
    removable: true,
    internal: kind.startsWith('internal'),
    kind,
    physicalDiskKey: `k:${key}`,
    busProtocol: 'USB',
    isDiskImage: kind === 'disk-image',
    isNetwork: kind === 'network',
    ...extra,
  };
}

let tmp = '';
const dir = (name: string, sub: string[] = []): string => {
  const p = nodePath.join(tmp, name);
  fs.mkdirSync(p, { recursive: true });
  for (const s of sub) fs.mkdirSync(nodePath.join(p, s), { recursive: true });
  return p;
};

beforeEach(() => {
  tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-devsvc-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function fakeProvider(initial: VolumeInfo[]) {
  let volumes = initial;
  let trigger: (() => void) | null = null;
  const provider: PlatformProvider = {
    listVolumes: () => Promise.resolve(volumes),
    watchVolumes(onChange) {
      trigger = onChange;
      return {
        close() {
          trigger = null;
        },
      };
    },
    eject: () => Promise.reject(new Error('tests never eject')),
    preventSleep: () => ({ release: () => undefined }),
    machineKind: () => Promise.resolve('laptop'),
  };
  return {
    provider,
    set(v: VolumeInfo[]) {
      volumes = v;
    },
    fire() {
      trigger?.();
    },
    watching: () => trigger !== null,
  };
}

const NO_GUARD = createWriteGuard(() => []);
const driveDeps = (id: string) => ({
  guard: NO_GUARD,
  nowIso: () => '2026-11-10T10:00:00.000Z',
  newId: () => id,
});

describe('role assignment', () => {
  const ins = (rootNames: string[], readable = true) => ({
    readable,
    rootNames,
    drive: null,
    error: null,
  });
  it('cards, camera-folder volumes and drive.json destinations', () => {
    expect(assignRole(vol('a', '/x', 'sd-card'), ins([]))).toBe('source-candidate');
    expect(assignRole(vol('a', '/x', 'ssd'), ins(['PRIVATE', 'notes']))).toBe('source-candidate'); // CFexpress reader
    expect(assignRole(vol('a', '/x', 'ssd'), ins(['Footage']))).toBe('unassigned');
    // A general-purpose SSD that also holds a DCIM folder among many project folders is not a card.
    expect(
      assignRole(
        vol('a', '/x', 'ssd'),
        ins([
          'DCIM',
          'Music',
          'Portfolio',
          'Vlogs',
          'Movies',
          'Trip - Lisbon',
          'System Volume Information',
        ]),
      ),
    ).toBe('unassigned');
    expect(assignRole(vol('a', '/x', 'ssd'), ins(['DCIM', 'PRIVATE', 'AVF_INFO', 'MISC']))).toBe(
      'source-candidate',
    );
    expect(assignRole(vol('a', '/x', 'disk-image'), ins(['DCIM']))).toBe('source-candidate');
    expect(assignRole(vol('a', '/x', 'internal-laptop'), ins(['DCIM']))).toBe('unassigned');
    expect(assignRole(vol('a', '/x', 'network'), ins(['DCIM']))).toBe('unassigned');
    expect(assignRole(vol('a', '/x', 'sd-card'), ins([], false))).toBe('source-candidate');
    expect(assignRole(vol('a', '/x', 'ssd'), ins([], false))).toBe('unassigned');
    expect(cameraFoldersOf(['dcim', 'MISC', 'M4ROOT', 'CLIPS'])).toEqual([
      'CLIPS',
      'M4ROOT',
      'dcim',
    ]);
  });
});

describe('device service', () => {
  it('assigns roles, emits insert/connect and remove/disconnect events, guards sources', async () => {
    const card = dir('CARD', ['DCIM/100MSDCF']);
    fs.writeFileSync(nodePath.join(card, 'DCIM', '100MSDCF', 'DSC00001.ARW'), 'raw-bytes');
    const t7 = dir('T7');
    await createDriveFile(
      t7,
      { name: 'T7 Alex', volume: { volumeUuid: 'UUID-disk4s1' } },
      driveDeps('6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'),
    );
    const internal = dir('Data', ['DCIM']);
    const fake = fakeProvider([
      vol('disk5s1', card, 'sd-card'),
      vol('disk4s1', t7, 'ssd'),
      vol('disk3s5', internal, 'internal-laptop'),
    ]);
    const svc = createDeviceService({
      provider: fake.provider,
      identity: { store: createMemoryIdentityStore(), hashHex },
    });
    const events: DeviceEvent[] = [];
    svc.on((e) => events.push(e));
    await svc.start();
    expect(fake.watching()).toBe(true);
    expect(events.map((e) => [e.type, e.entry.volume.volumeKey])).toEqual([
      ['source-inserted', 'disk5s1'],
      ['destination-connected', 'disk4s1'],
    ]);
    const dest = events[1];
    expect(dest?.type === 'destination-connected' ? dest.clone : 'x').toBeNull();
    expect(svc.list().find((e) => e.volume.volumeKey === 'disk4s1')?.drive?.name).toBe('T7 Alex');
    expect(svc.sourcePaths()).toEqual([card]);
    expect(() => {
      svc.writeGuard.assertWritable(nodePath.join(card, 'DCIM', 'x.part'));
    }).toThrow(expect.objectContaining({ code: 'SOURCE_WRITE_FORBIDDEN' }) as Error);
    expect(() => {
      svc.writeGuard.assertWritable(nodePath.join(t7, 'Trip', 'x.part'));
    }).not.toThrow();

    // no change → no events
    events.length = 0;
    await svc.refresh();
    expect(events).toEqual([]);

    // card pulled
    fake.set([vol('disk4s1', t7, 'ssd'), vol('disk3s5', internal, 'internal-laptop')]);
    await svc.refresh();
    expect(events.map((e) => [e.type, e.entry.volume.volumeKey])).toEqual([
      ['source-removed', 'disk5s1'],
    ]);
    expect(svc.sourcePaths()).toEqual([]);

    // destination pulled, via the watcher callback
    events.length = 0;
    fake.set([vol('disk3s5', internal, 'internal-laptop')]);
    fake.fire();
    await svc.refresh();
    expect(events.map((e) => e.type)).toEqual(['destination-disconnected']);
    svc.stop();
    expect(fake.watching()).toBe(false);
  });

  it('a volume that gains a drive.json becomes a destination', async () => {
    const blank = dir('Blank');
    const fake = fakeProvider([vol('disk6s1', blank, 'ssd')]);
    const svc = createDeviceService({ provider: fake.provider });
    const events: DeviceEvent[] = [];
    svc.on((e) => events.push(e));
    await svc.refresh();
    expect(events).toEqual([]);
    await createDriveFile(
      blank,
      { name: 'New', volume: { volumeUuid: null } },
      driveDeps('0a1b2c3d-4e5f-4a6b-8c7d-8e9fa0b1c2d3'),
    );
    await svc.refresh();
    expect(events.map((e) => e.type)).toEqual(['destination-connected']);
  });

  it('detects a cloned destination (same drive id on two connected volumes)', async () => {
    const a = dir('A');
    const b = dir('B');
    const id = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
    await createDriveFile(a, { name: 'T7', volume: { volumeUuid: 'UUID-a' } }, driveDeps(id));
    fs.mkdirSync(nodePath.join(b, '_DIT'));
    fs.copyFileSync(nodePath.join(a, '_DIT', 'drive.json'), nodePath.join(b, '_DIT', 'drive.json'));
    const svc = createDeviceService({
      provider: fakeProvider([vol('a', a, 'ssd'), vol('b', b, 'ssd')]).provider,
    });
    const events: DeviceEvent[] = [];
    svc.on((e) => events.push(e));
    await svc.refresh();
    expect(svc.clones()).toEqual([
      { driveId: id, volumeKeys: ['a', 'b'], reason: 'both-connected' },
    ]);
    expect(
      events.every(
        (e) => e.type === 'destination-connected' && e.clone?.reason === 'both-connected',
      ),
    ).toBe(true);
  });

  it('a corrupt drive.json leaves the volume unassigned with an error', async () => {
    const v = dir('Bad', ['_DIT']);
    fs.writeFileSync(nodePath.join(v, '_DIT', 'drive.json'), '{oops');
    const svc = createDeviceService({ provider: fakeProvider([vol('bad', v, 'ssd')]).provider });
    await svc.refresh();
    expect(svc.list()[0]).toMatchObject({ role: 'unassigned', ready: true });
    expect(svc.list()[0]?.error).toMatch(/not valid JSON/);
  });

  it('identifies an inserted card (read-only) and recognizes it again after re-insertion', async () => {
    const card = dir('CARD', ['DCIM/100MSDCF']);
    fs.writeFileSync(nodePath.join(card, 'DCIM', '100MSDCF', 'DSC00001.ARW'), 'raw-bytes-1');
    const before = fs.readdirSync(card, { recursive: true }).sort();
    const store = createMemoryIdentityStore();
    const fake = fakeProvider([vol('disk5s1', card, 'sd-card', { volumeUuid: 'CARD-UUID' })]);
    const svc = createDeviceService({ provider: fake.provider, identity: { store, hashHex } });
    await svc.refresh();
    const first = await svc.identifyCard('disk5s1');
    expect(first.identity).toMatchObject({ recognition: 'unknown', shortLabel: 'CARD-01' });
    expect(svc.list()[0]?.card?.cardId).toBe(first.identity.cardId);
    expect(fs.readdirSync(card, { recursive: true }).sort()).toEqual(before); // nothing written

    fake.set([]);
    await svc.refresh();
    fs.writeFileSync(nodePath.join(card, 'DCIM', '100MSDCF', 'DSC00002.ARW'), 'raw-bytes-2'); // shot more
    fake.set([vol('disk9s1', card, 'sd-card', { volumeUuid: 'CARD-UUID' })]); // other slot: new device id
    await svc.refresh();
    const again = await svc.identifyCard('disk9s1');
    expect(again.identity).toMatchObject({
      cardId: first.identity.cardId,
      recognition: 'same-new-files',
    });
    await expect(svc.identifyCard('nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('identifyCard needs an identity store', async () => {
    const card = dir('CARD', ['DCIM']);
    const svc = createDeviceService({
      provider: fakeProvider([vol('c', card, 'sd-card')]).provider,
    });
    await svc.refresh();
    await expect(svc.identifyCard('c')).rejects.toMatchObject({ code: 'DEPENDENCY_MISSING' });
  });
});
