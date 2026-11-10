import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import type { CardId } from '@dit/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  cardSerialId,
  computeCardFingerprint,
  confirmSamePhysicalCard,
  createMemoryIdentityStore,
  diffListings,
  isOsNoise,
  listCardFiles,
  listingText,
  normalizeListing,
  proposeShortLabel,
  readFileHead,
  recognizeAndRecord,
  recognizeCard,
  type CardListingEntry,
  type CardObservation,
  type IdentityStore,
} from './identity.js';

const hashHex = (d: Uint8Array): string =>
  createHash('sha256').update(d).digest('hex').slice(0, 32);
const NOW = '2026-11-10T10:00:00.000Z';

interface FakeCard {
  serial: string | null;
  label?: string | null;
  capacity?: number;
  files: Record<string, string>; // relPath → content
  mtime?: number;
}

async function observe(card: FakeCard): Promise<CardObservation> {
  const entries: CardListingEntry[] = Object.entries(card.files).map(([relPath, c]) => ({
    relPath,
    size: Buffer.byteLength(c),
    mtimeMs: card.mtime ?? 1_700_000_000_000,
  }));
  return computeCardFingerprint({
    volume: {
      volumeUuid: card.serial,
      volumeSerial: null,
      label: card.label ?? 'EOS_DIGITAL',
      capacityBytes: card.capacity ?? 64e9,
    },
    entries,
    readHead: (rel, max) => Promise.resolve(Buffer.from(card.files[rel] ?? '').subarray(0, max)),
    hashHex,
  });
}

let ids = 0;
const newCardId = (): CardId => `card-${String(++ids)}` as CardId;

async function seen(store: IdentityStore, card: FakeCard, connected: CardId[] = []) {
  return recognizeAndRecord(store, await observe(card), {
    nowIso: NOW,
    newCardId,
    connectedCardIds: new Set(connected),
  });
}

const BASE = {
  'DCIM/100CANON/IMG_0001.CR3': 'aaaa',
  'DCIM/100CANON/IMG_0002.CR3': 'bbbb',
  'DCIM/100CANON/IMG_0003.CR3': 'cccc',
};

describe('card fingerprint', () => {
  it('normalizes paths (NFC, /, sorted), drops OS noise and hashes the listing lines', () => {
    const listing = normalizeListing([
      { relPath: 'DCIM\\b.JPG', size: 2, mtimeMs: 10.7 },
      { relPath: 'DCIM/Ș.JPG'.normalize('NFD'), size: 1, mtimeMs: 5 },
      { relPath: '.Spotlight-V100/Store-V2/x', size: 9, mtimeMs: 1 },
      { relPath: 'DCIM/._b.JPG', size: 1, mtimeMs: 1 },
      { relPath: 'System Volume Information/IndexerVolumeGuid', size: 1, mtimeMs: 1 },
    ]);
    expect(listing).toEqual([
      { relPath: 'DCIM/b.JPG', size: 2, mtimeMs: 10 },
      { relPath: 'DCIM/Ș.JPG'.normalize('NFC'), size: 1, mtimeMs: 5 },
    ]);
    expect(listingText(listing)).toBe(
      `DCIM/b.JPG\t2\t10\nDCIM/${'Ș'.normalize('NFC')}.JPG\t1\t5\n`,
    );
    expect(isOsNoise('.fseventsd/x')).toBe(true);
    expect(isOsNoise('DCIM/IMG.JPG')).toBe(false);
  });

  it('samples the first 8 media files (1 MiB heads) and totals the listing', async () => {
    const files: Record<string, string> = { 'MISC/notes.txt': 'zzz' };
    for (let i = 0; i < 10; i++)
      files[`DCIM/IMG_${String(i).padStart(4, '0')}.JPG`] = `img${String(i)}`;
    const r = await observe({ serial: 'S1', files });
    expect(r.samplePaths).toHaveLength(8);
    expect(r.samplePaths[0]).toBe('DCIM/IMG_0000.JPG');
    expect(r.samplePaths).not.toContain('MISC/notes.txt');
    const heads = r.samplePaths.map((p) => files[p] ?? '').join('');
    expect(r.fingerprint.sampleHash).toBe(hashHex(Buffer.from(heads)));
    expect(r.fingerprint).toMatchObject({
      volumeSerial: 'S1',
      fileCount: 11,
      totalBytes: 3 + 10 * 4,
    });
  });

  it('the listing hash is stable under OS noise and changes with content metadata', async () => {
    const a = await observe({ serial: 'S', files: BASE });
    const b = await observe({
      serial: 'S',
      files: { ...BASE, '.Trashes/501/x': 'q', '.DS_Store': 'x' },
    });
    const c = await observe({
      serial: 'S',
      files: { ...BASE, 'DCIM/100CANON/IMG_0003.CR3': 'ccccc' },
    });
    expect(b.fingerprint.listingHash).toBe(a.fingerprint.listingHash);
    expect(c.fingerprint.listingHash).not.toBe(a.fingerprint.listingHash);
  });

  it('serial id: volume UUID, else raw serial', () => {
    expect(
      cardSerialId({
        volumeUuid: 'a2ad48c0-e0a5-3920-94b6-a5c9ce380030',
        volumeSerial: '6AF2A23B',
      }),
    ).toBe('A2AD48C0-E0A5-3920-94B6-A5C9CE380030');
    expect(cardSerialId({ volumeUuid: null, volumeSerial: '69ad1c1c' })).toBe('serial:69AD1C1C');
    expect(cardSerialId({ volumeUuid: null, volumeSerial: null })).toBeNull();
  });
});

describe('card listing on disk (read-only)', () => {
  let tmp = '';
  beforeEach(() => {
    tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-card-'));
    fs.mkdirSync(nodePath.join(tmp, 'DCIM', '100MSDCF'), { recursive: true });
    fs.mkdirSync(nodePath.join(tmp, '.fseventsd'));
    fs.writeFileSync(nodePath.join(tmp, 'DCIM', '100MSDCF', 'DSC00001.ARW'), Buffer.alloc(3000, 7));
    fs.writeFileSync(nodePath.join(tmp, '.fseventsd', 'noise'), 'x');
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('lists regular files, skips OS noise and reads file heads', async () => {
    const files = await listCardFiles(tmp);
    expect(files.map((f) => [f.relPath, f.size])).toEqual([['DCIM/100MSDCF/DSC00001.ARW', 3000]]);
    const head = await readFileHead(tmp, files[0]?.osRelPath ?? '', 1024);
    expect(head.byteLength).toBe(1024);
    expect((await readFileHead(tmp, files[0]?.osRelPath ?? '', 1 << 20)).byteLength).toBe(3000);
  });
});

describe('card recognition: five outcomes', () => {
  let store: IdentityStore;
  beforeEach(() => {
    store = createMemoryIdentityStore();
  });

  it('first sighting → unknown, new card with CARD-01', async () => {
    const { identity, decision } = await seen(store, { serial: 'S1', files: BASE });
    expect(identity).toMatchObject({
      generation: 1,
      recognition: 'unknown',
      shortLabel: 'CARD-01',
    });
    expect(decision.cardId).toBeNull();
    expect(store.listCards()).toHaveLength(1);
  });

  it('same card, unchanged (also when only mtimes moved, e.g. FAT local time elsewhere)', async () => {
    const first = await seen(store, { serial: 'S1', files: BASE });
    const again = await seen(store, { serial: 'S1', files: BASE });
    expect(again.identity).toMatchObject({
      cardId: first.identity.cardId,
      recognition: 'same-unchanged',
      generation: 1,
    });
    const shifted = await seen(store, { serial: 'S1', files: BASE, mtime: 1_700_003_600_000 });
    expect(shifted.identity.recognition).toBe('same-unchanged');
  });

  it('same card with new files, then with deleted files', async () => {
    const first = await seen(store, { serial: 'S1', files: BASE });
    const more = await seen(store, {
      serial: 'S1',
      files: { ...BASE, 'DCIM/100CANON/IMG_0004.CR3': 'dddd' },
    });
    expect(more.identity).toMatchObject({
      cardId: first.identity.cardId,
      recognition: 'same-new-files',
      generation: 1,
    });
    expect(more.decision.diff.added).toEqual(['DCIM/100CANON/IMG_0004.CR3']);
    const fewer = await seen(store, {
      serial: 'S1',
      files: { 'DCIM/100CANON/IMG_0004.CR3': 'dddd', 'DCIM/100CANON/IMG_0001.CR3': 'aaaa' },
    });
    expect(fewer.identity).toMatchObject({ recognition: 'same-deleted-files', generation: 1 });
    expect(fewer.decision.diff.removed.sort()).toEqual([
      'DCIM/100CANON/IMG_0002.CR3',
      'DCIM/100CANON/IMG_0003.CR3',
    ]);
  });

  it('same serial but old files gone or names reused with other content → reformatted (generation + 1)', async () => {
    const first = await seen(store, { serial: 'S1', files: BASE });
    const wiped = await seen(store, {
      serial: 'S1',
      files: { 'DCIM/100CANON/IMG_0100.CR3': 'new!' },
    });
    expect(wiped.identity).toMatchObject({
      cardId: first.identity.cardId,
      recognition: 'reformatted',
      generation: 2,
    });
    const reused = await seen(store, {
      serial: 'S1',
      files: { 'DCIM/100CANON/IMG_0100.CR3': 'other content' },
    });
    expect(reused.identity).toMatchObject({ recognition: 'reformatted', generation: 3 });
    expect(store.generations(first.identity.cardId).map((g) => g.generation)).toEqual([1, 2, 3]);
  });

  it('same names and sizes but different sample bytes → reformatted', async () => {
    await seen(store, { serial: 'S1', files: BASE });
    const r = await seen(store, {
      serial: 'S1',
      files: { ...BASE, 'DCIM/100CANON/IMG_0001.CR3': 'AAAA' },
      mtime: 1_800_000_000_000,
    });
    expect(r.identity).toMatchObject({ recognition: 'reformatted', generation: 2 });
  });

  it('two cards with the same label and capacity are told apart by serial; new serial → possible reformat', async () => {
    const a = await seen(store, { serial: 'S1', files: BASE });
    const b = await seen(store, { serial: 'S2', files: { 'DCIM/100CANON/IMG_0900.CR3': 'zzzz' } });
    expect(b.identity.recognition).toBe('unknown');
    expect(b.identity.cardId).not.toBe(a.identity.cardId);
    expect(b.decision.possibleReformatOf).toEqual([a.identity.cardId]);
    expect(b.identity.shortLabel).toBe('CARD-02');
  });

  it('no serial: matches a known card by overlapping content', async () => {
    const a = await seen(store, { serial: null, files: BASE });
    const r = await seen(store, {
      serial: null,
      files: { ...BASE, 'DCIM/100CANON/IMG_0004.CR3': 'dddd' },
    });
    expect(r.identity).toMatchObject({ cardId: a.identity.cardId, recognition: 'same-new-files' });
    const other = await seen(store, { serial: null, files: { 'DCIM/X.CR3': 'q' } });
    expect(other.identity.recognition).toBe('unknown');
  });

  it('clone: identical content with a different serial is a new card noted as cloneOf', async () => {
    const a = await seen(store, { serial: 'S1', files: BASE });
    const twin = await seen(store, { serial: 'S9', files: BASE });
    expect(twin.identity.recognition).toBe('unknown');
    expect(twin.decision.cloneOf).toBe(a.identity.cardId);
    expect(store.getCard(twin.identity.cardId)?.cloneOf).toBe(a.identity.cardId);
  });

  it('clone: same serial while the known card is inserted → new card, cloneOf', async () => {
    const a = await seen(store, { serial: 'S1', files: BASE });
    const twin = await seen(store, { serial: 'S1', files: BASE }, [a.identity.cardId]);
    expect(twin.identity.cardId).not.toBe(a.identity.cardId);
    expect(twin.decision.cloneOf).toBe(a.identity.cardId);
  });

  it('recognizeCard does not write; confirmSamePhysicalCard links a reformatted card history', async () => {
    const a = await seen(store, { serial: 'S1', files: BASE });
    const obs = await observe({ serial: 'S7', files: { 'DCIM/N.CR3': 'n' } });
    recognizeCard(store, obs);
    expect(store.listCards()).toHaveLength(1);
    const b = await seen(store, { serial: 'S7', files: { 'DCIM/N.CR3': 'n' } });
    const linked = confirmSamePhysicalCard(store, b.identity.cardId, a.identity.cardId);
    expect(linked).toMatchObject({
      cardId: a.identity.cardId,
      generation: 2,
      recognition: 'reformatted',
      shortLabel: 'CARD-01',
    });
    expect(store.listCards()).toHaveLength(1);
    const back = await seen(store, { serial: 'S7', files: { 'DCIM/N.CR3': 'n' } });
    expect(back.identity).toMatchObject({
      cardId: a.identity.cardId,
      recognition: 'same-unchanged',
      generation: 2,
    });
    expect(() => confirmSamePhysicalCard(store, b.identity.cardId, a.identity.cardId)).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }) as Error,
    );
  });

  it('short labels continue after the highest CARD-NN', async () => {
    const s = createMemoryIdentityStore();
    expect(proposeShortLabel(s)).toBe('CARD-01');
    const obs = await observe({ serial: 'S1', files: BASE });
    const gen = { cardId: 'x' as CardId, generation: 1, ...obs, firstSeenAt: NOW, lastSeenAt: NOW };
    s.createCard(
      { cardId: 'x' as CardId, shortLabel: 'CARD-07', createdAt: NOW, cloneOf: null },
      gen,
    );
    s.createCard(
      { cardId: 'y' as CardId, shortLabel: 'A-cam', createdAt: NOW, cloneOf: null },
      { ...gen, cardId: 'y' as CardId },
    );
    expect(proposeShortLabel(s)).toBe('CARD-08');
  });

  it('diffListings compares paths case-insensitively', () => {
    const d = diffListings(
      [{ relPath: 'DCIM/A.JPG', size: 1, mtimeMs: 0 }],
      [
        { relPath: 'dcim/a.jpg', size: 1, mtimeMs: 5 },
        { relPath: 'DCIM/B.JPG', size: 1, mtimeMs: 0 },
      ],
    );
    expect(d).toEqual({ added: ['DCIM/B.JPG'], removed: [], changed: [], common: 1 });
  });
});
