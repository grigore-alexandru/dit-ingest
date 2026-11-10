import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import type { DriveFile, DriveId, IsoUtc } from '@dit/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDriveFile,
  detectDriveClones,
  driveFilePath,
  parseDriveFile,
  readDriveFile,
  regenerateDriveId,
} from './drive-file.js';
import { createWriteGuard } from './write-guard.js';

const ID1 = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const ID2 = '0a1b2c3d-4e5f-4a6b-8c7d-8e9fa0b1c2d3';

let tmp = '';
let dest = '';
let card = '';
beforeEach(() => {
  tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-drive-'));
  dest = nodePath.join(tmp, 'T7');
  card = nodePath.join(tmp, 'CARD');
  fs.mkdirSync(dest);
  fs.mkdirSync(nodePath.join(card, 'DCIM'), { recursive: true });
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const deps = (newId = ID1) => ({
  guard: createWriteGuard(() => [card]),
  nowIso: () => '2026-11-10T10:00:00.000Z',
  newId: () => newId,
});

describe('drive.json', () => {
  it('creates it atomically on a destination and reads it back', async () => {
    const file = await createDriveFile(
      dest,
      { name: ' T7 Alex ', volume: { volumeUuid: 'e55307e8-0cf5-338c-b40f-1cb3b2893ede' } },
      deps(),
    );
    expect(file).toEqual({
      schema: 1,
      driveId: ID1,
      volumeUuid: 'E55307E8-0CF5-338C-B40F-1CB3B2893EDE',
      name: 'T7 Alex',
      createdAt: '2026-11-10T10:00:00.000Z',
    });
    expect(await readDriveFile(dest)).toEqual(file);
    expect(fs.readdirSync(nodePath.join(dest, '_DIT'))).toEqual(['drive.json']); // no temp left behind
  });

  it('never writes on a source: not even the _DIT folder', async () => {
    await expect(
      createDriveFile(card, { name: 'x', volume: { volumeUuid: null } }, deps()),
    ).rejects.toMatchObject({
      code: 'SOURCE_WRITE_FORBIDDEN',
    });
    expect(fs.readdirSync(card)).toEqual(['DCIM']);
  });

  it('refuses to replace an existing drive.json and leaves it intact', async () => {
    const first = await createDriveFile(dest, { name: 'T7', volume: { volumeUuid: null } }, deps());
    await expect(
      createDriveFile(dest, { name: 'Other', volume: { volumeUuid: null } }, deps(ID2)),
    ).rejects.toMatchObject({
      code: 'NAME_COLLISION',
    });
    expect(await readDriveFile(dest)).toEqual(first);
    expect(fs.readdirSync(nodePath.join(dest, '_DIT'))).toEqual(['drive.json']);
  });

  it('requires a name', async () => {
    await expect(
      createDriveFile(dest, { name: '  ', volume: { volumeUuid: null } }, deps()),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('absent → null; corrupt → INVALID_INPUT', async () => {
    expect(await readDriveFile(dest)).toBeNull();
    fs.mkdirSync(nodePath.join(dest, '_DIT'));
    fs.writeFileSync(driveFilePath(dest), '{"schema":2}');
    await expect(readDriveFile(dest)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(() => parseDriveFile('{')).toThrow(
      expect.objectContaining({ code: 'INVALID_INPUT' }) as Error,
    );
  });

  it('regenerates the id after a confirmed clone, keeping the name', async () => {
    await createDriveFile(dest, { name: 'T7', volume: { volumeUuid: 'AAAA' } }, deps());
    const re = await regenerateDriveId(dest, { volumeUuid: 'BBBB' }, deps(ID2));
    expect(re).toMatchObject({ driveId: ID2, name: 'T7', volumeUuid: 'BBBB' });
    expect(await readDriveFile(dest)).toEqual(re);
    await expect(regenerateDriveId(card, { volumeUuid: null }, deps())).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('detectDriveClones', () => {
  const drive = (id: string, volumeUuid: string | null): DriveFile => ({
    schema: 1,
    driveId: id as DriveId,
    volumeUuid,
    name: 'T7',
    createdAt: '2026-11-10T10:00:00.000Z' as IsoUtc,
  });

  it('same id on two connected volumes → both-connected', () => {
    expect(
      detectDriveClones([
        { volume: { volumeKey: 'disk4s1', volumeUuid: 'U1' }, drive: drive(ID1, 'U1') },
        { volume: { volumeKey: 'disk5s1', volumeUuid: 'U2' }, drive: drive(ID1, 'U1') },
      ]),
    ).toEqual([{ driveId: ID1, volumeKeys: ['disk4s1', 'disk5s1'], reason: 'both-connected' }]);
  });

  it('same id but a different volume UUID → volume-uuid-mismatch (case-insensitive); unknown UUIDs prove nothing', () => {
    expect(
      detectDriveClones([
        { volume: { volumeKey: 'd', volumeUuid: 'U2' }, drive: drive(ID1, 'U1') },
      ]),
    ).toEqual([{ driveId: ID1, volumeKeys: ['d'], reason: 'volume-uuid-mismatch' }]);
    expect(
      detectDriveClones([
        { volume: { volumeKey: 'd', volumeUuid: 'u1' }, drive: drive(ID1, 'U1') },
      ]),
    ).toEqual([]);
    expect(
      detectDriveClones([
        { volume: { volumeKey: 'd', volumeUuid: null }, drive: drive(ID1, 'U1') },
      ]),
    ).toEqual([]);
    expect(
      detectDriveClones([
        { volume: { volumeKey: 'd', volumeUuid: 'U1' }, drive: drive(ID1, null) },
      ]),
    ).toEqual([]);
  });
});
