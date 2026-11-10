import fs from 'node:fs';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  CardId,
  DriveId,
  FileHash,
  FileRecordInput,
  IsoUtc,
  ProjectId,
  SessionId,
  SessionRecord,
} from '@dit/shared';
import { isDitError } from '../errors/index.js';
import {
  DriveRegistry,
  registryPathKey,
  resolveDriveRegistryLocation,
  toRegistryPath,
} from './index.js';
import { fakeClock, makeTempDir, recordingGuard, type RecordingGuard } from './test-helpers.js';

const DRIVE = 'd1c0ffee-0000-4000-8000-000000000001' as DriveId;
const HDD = 'd1c0ffee-0000-4000-8000-000000000002' as DriveId;
const CARD = 'cafe0000-0000-4000-8000-000000000001' as CardId;
const SESSION = '5e550000-0000-4000-8000-000000000001' as SessionId;
const H1 = '0123456789abcdef0123456789abcdef' as FileHash;
const H2 = 'fedcba9876543210fedcba9876543210' as FileHash;

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (isDitError(e)) return e.code;
    throw e;
  }
  throw new Error('expected a DitError');
}

function fileInput(over: Partial<FileRecordInput> = {}): FileRecordInput {
  return {
    hash: H1,
    size: 25_000_000,
    originalCardPath: 'DCIM/100MSDCF/DSC0001.ARW',
    originalName: 'DSC0001.ARW',
    cardId: CARD,
    cardGeneration: 1,
    cameraSerial: '5123456',
    originalTime: '2026:11:02 14:30:12',
    correctedTimeUtc: '2026-11-02T22:30:12.000Z' as IsoUtc,
    timeSource: 'exif-offset',
    timeConfidence: 'high',
    projectId: 'b0b00000-0000-4000-8000-000000000001' as ProjectId,
    sessionId: SESSION,
    ...over,
  };
}

const session: SessionRecord = {
  sessionId: SESSION,
  kind: 'ingest',
  state: 'running',
  startedAt: '2026-11-09T12:00:00.000Z' as IsoUtc,
  endedAt: null,
  projectId: null,
  cardId: CARD,
  cardGeneration: 1,
  note: null,
};

describe('registry paths', () => {
  it('stores relative, NFC, forward-slash paths', () => {
    expect(toRegistryPath('Trip\\Photos\\Day 01 - 02.11.2026\\a.ARW')).toBe(
      'Trip/Photos/Day 01 - 02.11.2026/a.ARW',
    );
    expect(toRegistryPath('./Bras\u0326ov/x.jpg')).toBe('Bra\u0219ov/x.jpg');
    expect(registryPathKey('Photos/Day 01/A.ARW')).toBe('photos/day 01/a.arw');
  });

  it.each(['', '/abs/x', 'C:/x', 'c:x', 'a//b', 'a/../b', 'a/./b', 'a/'])('rejects %j', (p) => {
    expect(codeOf(() => toRegistryPath(p))).toBe('INVALID_INPUT');
  });
});

describe('DriveRegistry', () => {
  let tmp: ReturnType<typeof makeTempDir>;
  let guard: RecordingGuard;
  let driveRoot: string;
  let reg: DriveRegistry;

  beforeEach(() => {
    tmp = makeTempDir();
    guard = recordingGuard();
    driveRoot = nodePath.join(tmp.dir, 'T7');
    fs.mkdirSync(driveRoot);
    reg = DriveRegistry.open({
      driveRoot,
      driveId: DRIVE,
      isNetwork: false,
      guard,
      clock: fakeClock(),
    });
    reg.sessions.start(session);
  });
  afterEach(() => {
    reg.close();
    tmp.cleanup();
  });

  it('lives at <driveRoot>/_DIT/registry.sqlite', () => {
    expect(reg.database.path).toBe(nodePath.join(driveRoot, '_DIT', 'registry.sqlite'));
    expect(fs.existsSync(reg.database.path)).toBe(true);
    expect(guard.calls).toContain(reg.database.path);
  });

  it('network destinations keep the registry in the local app-data dir', () => {
    const local = nodePath.join(tmp.dir, 'app', 'local-registries');
    const nas = nodePath.join(tmp.dir, 'nas');
    fs.mkdirSync(nas);
    expect(
      resolveDriveRegistryLocation({
        driveRoot: nas,
        driveId: HDD,
        isNetwork: true,
        localRegistriesDir: local,
      }),
    ).toEqual({
      dbPath: nodePath.join(local, `${HDD}.sqlite`),
      backupDir: nodePath.join(local, 'registry-backups'),
      backupPrefix: HDD,
    });
    const net = DriveRegistry.open({
      driveRoot: nas,
      driveId: HDD,
      isNetwork: true,
      localRegistriesDir: local,
      guard,
      clock: fakeClock(),
    });
    expect(fs.existsSync(nodePath.join(local, `${HDD}.sqlite`))).toBe(true);
    expect(fs.readdirSync(nas)).toEqual([]);
    net.close();
    expect(
      codeOf(() => resolveDriveRegistryLocation({ driveRoot: nas, driveId: HDD, isNetwork: true })),
    ).toBe('INVALID_INPUT');
    expect(
      codeOf(() =>
        resolveDriveRegistryLocation({
          driveRoot: nas,
          driveId: '../x' as DriveId,
          isNetwork: false,
        }),
      ),
    ).toBe('INVALID_INPUT');
  });

  it('refuses a registry that belongs to another drive id', () => {
    reg.close();
    expect(
      codeOf(() =>
        DriveRegistry.open({
          driveRoot,
          driveId: HDD,
          isNetwork: false,
          guard,
          clock: fakeClock(),
        }),
      ),
    ).toBe('INVALID_INPUT');
    reg = DriveRegistry.open({
      driveRoot,
      driveId: DRIVE,
      isNetwork: false,
      guard,
      clock: fakeClock(),
    });
  });

  it('stores every per-file field and normalizes the card path', () => {
    const f = reg.files.insert(
      fileInput({
        originalCardPath: 'DCIM\\100MSDCF\\DSC0001.ARW',
        originalName: 'Bras\u0326ov.ARW',
      }),
    );
    expect(f).toMatchObject({
      ...fileInput({ originalName: 'Bra\u0219ov.ARW' }),
      fileId: 1,
      createdAt: '2026-11-09T12:00:00.000Z',
    });
    expect(reg.files.get(f.fileId)).toEqual(f);
    expect(reg.files.findByHash(H1)).toEqual([f]);
    expect(reg.files.findByOrigin(CARD, 1, 'DCIM/100MSDCF/DSC0001.ARW')).toEqual([f]);
    expect(reg.files.listBySession(SESSION)).toEqual([f]);
  });

  it('validates hash, size and session', () => {
    expect(codeOf(() => reg.files.insert(fileInput({ hash: 'ABC' as FileHash })))).toBe(
      'INVALID_INPUT',
    );
    expect(codeOf(() => reg.files.insert(fileInput({ hash: H1.toUpperCase() as FileHash })))).toBe(
      'INVALID_INPUT',
    );
    expect(codeOf(() => reg.files.insert(fileInput({ size: -1 })))).toBe('INVALID_INPUT');
    expect(() => reg.files.insert(fileInput({ sessionId: 'nope' as SessionId }))).toThrow(
      /FOREIGN KEY/u,
    );
    expect(reg.files.findByHash(H1)).toEqual([]);
  });

  it('tracks status per destination; Verified only through a matching hash', () => {
    const f = reg.files.insert(fileInput());
    const path =
      'Trip - SF - November 2026/Photos/Day 01 - 02.11.2026/20261102_143012_A7IV_DSC0001.ARW';
    reg.files.setDestinationStatus(f.fileId, DRIVE, 'Copying', path);
    reg.files.setDestinationStatus(f.fileId, HDD, 'Pending', path);

    expect(codeOf(() => reg.files.setDestinationStatus(f.fileId, DRIVE, 'Verified', path))).toBe(
      'INVALID_INPUT',
    );
    expect(codeOf(() => reg.files.markVerified(f.fileId, DRIVE, path, H2))).toBe('HASH_MISMATCH');
    expect(reg.files.getDestinations(f.fileId).find((d) => d.driveId === DRIVE)?.status).toBe(
      'Copying',
    );

    const v = reg.files.markVerified(f.fileId, DRIVE, path, H1);
    expect(v).toMatchObject({
      status: 'Verified',
      relPath: path,
      verifiedAt: '2026-11-09T12:00:00.000Z',
    });
    expect(reg.files.getDestinations(f.fileId).map((d) => [d.driveId, d.status])).toEqual([
      [DRIVE, 'Verified'],
      [HDD, 'Pending'],
    ]);
    expect(reg.files.countByStatus(DRIVE)).toMatchObject({ Verified: 1, Pending: 0 });
    expect(codeOf(() => reg.files.markVerified(999, DRIVE, path, H1))).toBe('NOT_FOUND');
    expect(codeOf(() => reg.files.setDestinationStatus(999, DRIVE, 'Pending', 'x'))).toBe(
      'NOT_FOUND',
    );
  });

  it('a destination path is held once, compared case-insensitively and NFC', () => {
    const a = reg.files.insert(fileInput());
    const b = reg.files.insert(
      fileInput({ hash: H2, originalCardPath: 'DCIM/100MSDCF/DSC0002.ARW' }),
    );
    reg.files.setDestinationStatus(a.fileId, DRIVE, 'Pending', 'Bras\u0326ov/Day 01/X.ARW');
    expect(
      codeOf(() =>
        reg.files.setDestinationStatus(b.fileId, DRIVE, 'Pending', 'bra\u0219ov/day 01/x.arw'),
      ),
    ).toBe('NAME_COLLISION');
    expect(reg.files.findOccupant(DRIVE, 'BRA\u0218OV/DAY 01/x.ARW')?.file.fileId).toBe(a.fileId);
    // same path on another drive is fine; a Duplicate does not hold the path
    reg.files.setDestinationStatus(b.fileId, HDD, 'Pending', 'Bra\u0219ov/Day 01/X.ARW');
    reg.files.setDestinationStatus(a.fileId, DRIVE, 'Duplicate', 'Bra\u0219ov/Day 01/X.ARW');
    expect(reg.files.findOccupant(DRIVE, 'Bra\u0219ov/Day 01/X.ARW')).toBeNull();
    reg.files.setDestinationStatus(b.fileId, DRIVE, 'Pending', 'bra\u0219ov/day 01/x.arw');
    expect(reg.files.findOccupant(DRIVE, 'Bra\u0219ov/Day 01/X.ARW')?.file.fileId).toBe(b.fileId);
  });

  it('a crash inside a batch leaves no partial file records', () => {
    expect(() =>
      reg.withBatch(() => {
        const f = reg.files.insert(fileInput());
        reg.files.setDestinationStatus(f.fileId, DRIVE, 'Pending', 'a/b.ARW');
        throw new Error('power loss');
      }),
    ).toThrow('power loss');
    expect(reg.files.findByHash(H1)).toEqual([]);
    expect(reg.files.countByStatus(DRIVE).Pending).toBe(0);
  });

  it('records sessions and card observations', () => {
    const done = reg.sessions.setState(SESSION, 'completed');
    expect(done.endedAt).toBe('2026-11-09T12:00:00.000Z');
    expect(reg.sessions.setState(SESSION, 'paused').endedAt).toBeNull();
    expect(codeOf(() => reg.sessions.setState('x' as SessionId, 'running'))).toBe('NOT_FOUND');
    expect(reg.sessions.list()).toHaveLength(1);

    const fingerprint = {
      volumeSerial: 'ABCD1234',
      label: 'NO NAME',
      capacityBytes: 128e9,
      listingHash: H1,
      sampleHash: H2,
      fileCount: 10,
      totalBytes: 250e6,
    };
    reg.cardObservations.add({
      cardId: CARD,
      generation: 1,
      sessionId: SESSION,
      observedAt: '2026-11-09T12:00:00.000Z' as IsoUtc,
      recognition: 'unknown',
      fingerprint,
    });
    expect(reg.cardObservations.listByCard(CARD)).toEqual([
      {
        cardId: CARD,
        generation: 1,
        sessionId: SESSION,
        observedAt: '2026-11-09T12:00:00.000Z',
        recognition: 'unknown',
        fingerprint,
      },
    ]);
    expect(reg.cardObservations.listBySession(SESSION)).toHaveLength(1);
  });

  it('every write consults the guard with the registry path', () => {
    guard.forbidden.push(reg.database.path);
    expect(codeOf(() => reg.files.insert(fileInput()))).toBe('SOURCE_WRITE_FORBIDDEN');
    guard.forbidden.length = 0;
    expect(reg.files.findByHash(H1)).toEqual([]);
  });

  it('backs up into _DIT/registry-backups', () => {
    const b = reg.createBackup('session-end');
    expect(nodePath.dirname(b.path)).toBe(nodePath.join(driveRoot, '_DIT', 'registry-backups'));
    expect(b.name).toMatch(/^registry-\d{8}T\d{9}Z\.v1\.session-end\.sqlite$/u);
  });
});
