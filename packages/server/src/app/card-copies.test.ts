import { describe, expect, it } from 'vitest';
import {
  cardHealthOf,
  singleCopyOf,
  type CopyRun,
  type DriveProbe,
  type ItemCopies,
} from './card-copies.js';

const FILE = { relPath: 'DCIM/100MSDCF/DSC00001.ARW', sizeBytes: 100, mtimeMs: 1_000_000 };
const probe: DriveProbe = { diskOf: (t) => t.diskAtCopy, stillThere: () => true };

function run(over: Partial<ItemCopies> = {}, failed = false, createdAt = '2026-11-10T10:00:00Z') {
  const item: ItemCopies = {
    sourceId: 'v1',
    cardId: 'card-1',
    generation: 1,
    ...FILE,
    targets: new Map(
      ['a', 'b'].map((d) => [d, { driveId: d, diskAtCopy: d, relPath: `x/${d}`, hash: 'h' }]),
    ),
    ...over,
  };
  return {
    createdAt,
    failed,
    cardIds: new Set(['card-1']),
    copies: new Map([['i1', item]]),
  } satisfies CopyRun;
}

const health = (runs: CopyRun[], files = [FILE]) =>
  cardHealthOf({ cardId: 'card-1', generation: 1, files }, runs, 2, probe);

describe('cardHealthOf', () => {
  it('counts a file only when name, size and time all match the copied one', () => {
    expect(health([run()])).toBe('safe-to-format');
    expect(health([run()], [{ ...FILE, sizeBytes: 101 }])).toBe('incomplete');
    expect(health([run()], [{ ...FILE, mtimeMs: FILE.mtimeMs + 60_000 }])).toBe('incomplete');
  });

  it('still recognises a file after the computer changed time zone', () => {
    // Cards carry local time without an offset, so the same file reads whole hours apart.
    const hours = (n: number) => [{ ...FILE, mtimeMs: FILE.mtimeMs + n * 3_600_000 }];
    expect(health([run()], hours(-10))).toBe('safe-to-format');
    expect(health([run()], hours(5.75))).toBe('safe-to-format'); // quarter-hour zones
    expect(health([run()], hours(48))).toBe('incomplete'); // further than any two zones
  });

  it('counts a later copy of the same content (Sync), but not of other content', () => {
    const one = run({
      targets: new Map([['a', { driveId: 'a', diskAtCopy: 'a', relPath: 'a', hash: 'h' }]]),
    });
    const mirrored = (hash: string): DriveProbe => ({
      ...probe,
      laterCopies: (h) =>
        h === hash ? [{ driveId: 'b', diskAtCopy: 'b', relPath: 'b', hash: h }] : [],
    });
    const card = { cardId: 'card-1', generation: 1, files: [FILE] };
    expect(cardHealthOf(card, [one], 2, mirrored('h'))).toBe('safe-to-format');
    expect(cardHealthOf(card, [one], 2, mirrored('other'))).toBe('single-copy');
    expect(singleCopyOf([one], 2, mirrored('h')).files).toBe(0);
  });

  it('ignores copies of an earlier generation of the card (reformatted)', () => {
    expect(health([run({ generation: 2 })])).toBe('incomplete');
  });

  it('adds up copies made by separate jobs', () => {
    const only = (d: string) =>
      run({ targets: new Map([[d, { driveId: d, diskAtCopy: d, relPath: d, hash: 'h' }]]) });
    expect(health([only('a')])).toBe('single-copy');
    expect(health([only('a'), only('b')])).toBe('safe-to-format');
  });

  it('reports errors only while the latest failed job left files uncopied', () => {
    const failed = run({ targets: new Map() }, true, '2026-11-10T10:00:00Z');
    expect(health([failed])).toBe('errors');
    expect(health([failed, run({}, false, '2026-11-11T10:00:00Z')])).toBe('safe-to-format');
  });

  it('never says safe to format when the card contents are unknown', () => {
    expect(
      cardHealthOf({ cardId: 'card-1', generation: 1, files: null }, [run()], 2, probe),
    ).not.toBe('safe-to-format');
  });
});
