import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  CardFingerprint,
  CardId,
  DriveId,
  FileHash,
  IsoUtc,
  ProjectId,
  SessionId,
  StoredCard,
  StoredDrive,
} from '@dit/shared';
import { isDitError } from '../errors/index.js';
import { Catalog } from './index.js';
import { fakeClock, makeTempDir, recordingGuard } from './test-helpers.js';

const T = '2026-11-09T12:00:00.000Z' as IsoUtc;
const T2 = '2026-11-10T08:00:00.000Z' as IsoUtc;
const H1 = '0123456789abcdef0123456789abcdef' as FileHash;
const H2 = 'fedcba9876543210fedcba9876543210' as FileHash;

function fp(over: Partial<CardFingerprint> = {}): CardFingerprint {
  return {
    volumeSerial: 'ABCD1234',
    label: 'NO NAME',
    capacityBytes: 128_000_000_000,
    listingHash: 'a'.repeat(32),
    sampleHash: 'b'.repeat(32),
    fileCount: 100,
    totalBytes: 2_500_000_000,
    ...over,
  };
}
function card(id: string, over: Partial<StoredCard> = {}): StoredCard {
  return {
    cardId: id as CardId,
    generation: 1,
    fingerprint: fp(),
    shortLabel: null,
    firstSeenAt: T,
    lastSeenAt: T,
    ...over,
  };
}
function drive(id: string, over: Partial<StoredDrive> = {}): StoredDrive {
  return {
    driveId: id as DriveId,
    volumeUuid: `vol-${id}`,
    name: `Drive ${id}`,
    physicalDiskKey: `disk-${id}`,
    isNetwork: false,
    createdAt: T,
    lastSeenAt: T,
    ...over,
  };
}

describe('Catalog', () => {
  let tmp: ReturnType<typeof makeTempDir>;
  let catalog: Catalog;

  beforeEach(() => {
    tmp = makeTempDir();
    catalog = Catalog.open({
      path: nodePath.join(tmp.dir, 'catalog.sqlite'),
      guard: recordingGuard(),
      clock: fakeClock(),
    });
  });
  afterEach(() => {
    catalog.close();
    tmp.cleanup();
  });

  describe('IdentityStore', () => {
    it('round-trips cards and drives', async () => {
      const store = catalog.identityStore;
      await store.saveCard(card('c1', { shortLabel: 'CARD-07' }));
      await store.saveDrive(drive('d1'));
      expect(await store.findCardsByFingerprint(fp())).toEqual([
        card('c1', { shortLabel: 'CARD-07' }),
      ]);
      expect(await store.getDrive('d1' as DriveId)).toEqual(drive('d1'));
      expect(await store.getDrive('nope' as DriveId)).toBeNull();
      await store.saveDrive(drive('d1', { name: 'T7 Alex', lastSeenAt: T2 }));
      expect(await store.getDrive('d1' as DriveId)).toMatchObject({
        name: 'T7 Alex',
        createdAt: T,
        lastSeenAt: T2,
      });
    });

    it('finds candidates by serial, listing hash, sample hash or label + capacity', async () => {
      const store = catalog.identityStore;
      await store.saveCard(card('c1'));
      const other = {
        volumeSerial: 'FFFF0000',
        label: 'EOS_DIGITAL',
        capacityBytes: 64e9,
        listingHash: 'c'.repeat(32),
        sampleHash: 'd'.repeat(32),
      };
      const ids = async (f: CardFingerprint) =>
        (await store.findCardsByFingerprint(f)).map((c) => c.cardId);
      expect(await ids(fp(other))).toEqual([]);
      expect(await ids(fp({ ...other, volumeSerial: 'ABCD1234' }))).toEqual(['c1']);
      expect(await ids(fp({ ...other, listingHash: 'a'.repeat(32) }))).toEqual(['c1']);
      expect(await ids(fp({ ...other, sampleHash: 'b'.repeat(32) }))).toEqual(['c1']);
      expect(await ids(fp({ ...other, label: 'NO NAME', capacityBytes: 128_000_000_000 }))).toEqual(
        ['c1'],
      );
      expect(await ids(fp({ ...other, label: 'NO NAME' }))).toEqual([]);
    });

    it('null serials and null labels do not match each other spuriously', async () => {
      const store = catalog.identityStore;
      await store.saveCard(card('c1', { fingerprint: fp({ volumeSerial: null, label: null }) }));
      const probe = fp({
        volumeSerial: null,
        label: null,
        capacityBytes: 1,
        listingHash: 'e'.repeat(32),
        sampleHash: 'f'.repeat(32),
      });
      expect(await store.findCardsByFingerprint(probe)).toEqual([]);
      expect(
        await store.findCardsByFingerprint({ ...probe, capacityBytes: 128_000_000_000 }),
      ).toHaveLength(1);
    });

    it('returns each card once, latest generation, most recently seen first', async () => {
      const store = catalog.identityStore;
      await store.saveCard(card('c1'));
      await store.saveCard(card('c2', { lastSeenAt: T2 }));
      const regen = await store.newGeneration(
        'c1' as CardId,
        fp({ volumeSerial: '99990000', listingHash: 'c'.repeat(32) }),
        T2,
      );
      expect(regen).toMatchObject({ cardId: 'c1', generation: 2, lastSeenAt: T2, firstSeenAt: T });
      // the old serial (generation 1) still finds the card, reported with its latest generation
      const found = await store.findCardsByFingerprint(fp());
      expect(found.map((c) => [c.cardId, c.generation])).toEqual([
        ['c1', 2],
        ['c2', 1],
      ]);
      expect(
        catalog.cards
          .generations('c1' as CardId)
          .map((g) => [g.generation, g.fingerprint.volumeSerial, g.firstSeenAt]),
      ).toEqual([
        [1, 'ABCD1234', T],
        [2, '99990000', T2],
      ]);
    });

    it('newGeneration of an unknown card rejects with NOT_FOUND', async () => {
      await expect(catalog.identityStore.newGeneration('x' as CardId, fp(), T)).rejects.toSatisfy(
        (e) => isDitError(e, 'NOT_FOUND'),
      );
      await expect(catalog.identityStore.saveCard(card('c', { generation: 0 }))).rejects.toSatisfy(
        (e) => isDitError(e, 'INVALID_INPUT'),
      );
    });

    it('short label can be set later', () => {
      catalog.cards.save(card('c1'));
      catalog.cards.setShortLabel('c1' as CardId, 'CARD-07');
      expect(catalog.cards.get('c1' as CardId)?.shortLabel).toBe('CARD-07');
      expect(() => {
        catalog.cards.setShortLabel('zz' as CardId, 'x');
      }).toThrow();
    });
  });

  it('projects and replicas', () => {
    const pid = 'p1' as ProjectId;
    catalog.drives.save(drive('ssd'));
    catalog.drives.save(drive('hdd'));
    catalog.projects.save({ projectId: pid, name: 'Trip - SF', template: 'trip', createdAt: T });
    catalog.projects.saveReplica({
      projectId: pid,
      driveId: 'ssd' as DriveId,
      relPath: 'Trip - SF',
      role: 'master',
      status: 'in-sync',
      lastSyncAt: null,
    });
    catalog.projects.saveReplica({
      projectId: pid,
      driveId: 'hdd' as DriveId,
      relPath: 'Archive\\Trip - SF',
      role: 'backup',
      status: 'behind',
      lastSyncAt: null,
    });
    catalog.projects.setReplicaStatus(pid, 'hdd' as DriveId, 'in-sync', T2);
    expect(catalog.projects.listReplicas(pid)).toEqual([
      {
        projectId: pid,
        driveId: 'ssd',
        relPath: 'Trip - SF',
        role: 'master',
        status: 'in-sync',
        lastSyncAt: null,
      },
      {
        projectId: pid,
        driveId: 'hdd',
        relPath: 'Archive/Trip - SF',
        role: 'backup',
        status: 'in-sync',
        lastSyncAt: T2,
      },
    ]);
    expect(catalog.projects.listReplicasByDrive('hdd' as DriveId)).toHaveLength(1);
    expect(catalog.projects.get(pid)?.name).toBe('Trip - SF');
    expect(() => {
      catalog.projects.setReplicaStatus(pid, 'nope' as DriveId, 'missing');
    }).toThrow();
  });

  it('sessions', () => {
    const sid = 's1' as SessionId;
    catalog.sessions.start({
      sessionId: sid,
      kind: 'ingest',
      state: 'running',
      startedAt: T,
      endedAt: null,
      projectId: null,
      cardId: null,
      cardGeneration: null,
      note: null,
    });
    expect(catalog.sessions.setState(sid, 'failed').endedAt).toBe(T);
  });

  describe('hash → locations index', () => {
    beforeEach(() => {
      catalog.drives.save(drive('ssd'));
      catalog.drives.save(drive('hdd'));
      catalog.drives.save(drive('hdd-part2', { physicalDiskKey: 'disk-hdd' }));
      catalog.drives.save(drive('nas', { physicalDiskKey: null, isNetwork: true }));
    });

    it('indexes locations case-insensitively per drive', () => {
      catalog.locations.upsert({
        hash: H1,
        size: 10,
        driveId: 'ssd' as DriveId,
        relPath: 'P/Photos/A.ARW',
        status: 'Pending',
      });
      catalog.locations.upsert({
        hash: H1,
        size: 10,
        driveId: 'ssd' as DriveId,
        relPath: 'p/photos/a.arw',
        status: 'Verified',
      });
      expect(catalog.locations.listByDrive('ssd' as DriveId)).toEqual([
        {
          hash: H1,
          size: 10,
          driveId: 'ssd',
          relPath: 'p/photos/a.arw',
          status: 'Verified',
          updatedAt: T,
        },
      ]);
      expect(catalog.locations.findByHash(H2)).toEqual([]);
      expect(catalog.locations.remove('ssd' as DriveId, 'P/PHOTOS/A.ARW')).toBe(true);
      expect(catalog.locations.findByHash(H1)).toEqual([]);
      expect(() => {
        catalog.locations.upsert({
          hash: H1,
          size: 10,
          driveId: 'unknown' as DriveId,
          relPath: 'x',
          status: 'Pending',
        });
      }).toThrow(/FOREIGN KEY/u);
    });

    it('counts verified copies on distinct physical drives only (G7)', () => {
      const put = (d: string, status: 'Verified' | 'Pending') => {
        catalog.locations.upsert({
          hash: H1,
          size: 10,
          driveId: d as DriveId,
          relPath: `${d}/a.arw`,
          status,
        });
      };
      put('ssd', 'Verified');
      expect(catalog.locations.verifiedPhysicalCopies(H1)).toBe(1);
      put('hdd', 'Pending');
      expect(catalog.locations.verifiedPhysicalCopies(H1)).toBe(1);
      put('hdd-part2', 'Verified');
      expect(catalog.locations.verifiedPhysicalCopies(H1)).toBe(2);
      put('hdd', 'Verified'); // same physical disk as hdd-part2
      expect(catalog.locations.verifiedPhysicalCopies(H1)).toBe(2);
      put('nas', 'Verified'); // no physical key: counts as itself
      expect(catalog.locations.verifiedPhysicalCopies(H1)).toBe(3);
    });
  });

  it('backs up into the default catalog backup dir', () => {
    const b = catalog.createBackup('manual');
    expect(nodePath.dirname(b.path)).toBe(nodePath.join(tmp.dir, 'registry-backups', 'catalog'));
    expect(b.name.startsWith('catalog-')).toBe(true);
  });
});
