import { describe, expect, it } from 'vitest';
import {
  CaseInsensitiveNameSet,
  checkPathLength,
  equalsIgnoreCase,
  foldKey,
  nfc,
  resolveCollision,
  splitExt,
  withCollisionSuffix,
} from './index.js';

const NFD_BRASOV = 'Brașov'; // s + combining comma below
const NFC_BRASOV = 'Brașov'; // ș

describe('NFC and case-insensitive helpers', () => {
  it('normalizes decomposed diacritics to NFC', () => {
    expect(nfc(NFD_BRASOV)).toBe(NFC_BRASOV);
    expect(nfc('Šibenik')).toBe('Šibenik');
  });

  it('compares NFD/NFC and different case as equal', () => {
    expect(equalsIgnoreCase('Day 01', 'day 01')).toBe(true);
    expect(equalsIgnoreCase(NFD_BRASOV, NFC_BRASOV.toUpperCase())).toBe(true);
    expect(equalsIgnoreCase('DSC0001.ARW', 'DSC0001.arw')).toBe(true);
    expect(equalsIgnoreCase('Day 01', 'Day 02')).toBe(false);
    expect(foldKey('Photos/Day 01')).toBe('photos/day 01');
  });

  it('CaseInsensitiveNameSet matches across case and normalization', () => {
    const set = new CaseInsensitiveNameSet(['DSC0001.ARW', NFD_BRASOV]);
    expect(set.has('dsc0001.arw')).toBe(true);
    expect(set.has(NFC_BRASOV)).toBe(true);
    expect(set.has('DSC0002.ARW')).toBe(false);
    expect(set.size).toBe(2);
  });
});

describe('collision suffix', () => {
  it('inserts _N before the extension', () => {
    expect(withCollisionSuffix('DSC0001.ARW', 0)).toBe('DSC0001.ARW');
    expect(withCollisionSuffix('DSC0001.ARW', 1)).toBe('DSC0001_1.ARW');
    expect(withCollisionSuffix('DSC0001.ARW', 2)).toBe('DSC0001_2.ARW');
    expect(withCollisionSuffix('README', 1)).toBe('README_1');
    expect(withCollisionSuffix('.xmp', 1)).toBe('.xmp_1');
    expect(() => withCollisionSuffix('a', -1)).toThrow(RangeError);
  });

  it('picks the first free name, case-insensitively', () => {
    const taken = new CaseInsensitiveNameSet(['dsc0001.arw', 'DSC0001_1.ARW']);
    expect(resolveCollision('DSC0001.ARW', (n) => taken.has(n))).toEqual({
      name: 'DSC0001_2.ARW',
      suffix: 2,
    });
    expect(resolveCollision('DSC0009.ARW', (n) => taken.has(n))).toEqual({
      name: 'DSC0009.ARW',
      suffix: 0,
    });
  });

  it('splitExt handles dotless and leading-dot names', () => {
    expect(splitExt('a.b.c')).toEqual({ stem: 'a.b', ext: 'c' });
    expect(splitExt('noext')).toEqual({ stem: 'noext', ext: '' });
    expect(splitExt('.hidden')).toEqual({ stem: '.hidden', ext: '' });
    expect(splitExt('trailing.')).toEqual({ stem: 'trailing.', ext: '' });
  });
});

describe('long path warning', () => {
  it('warns strictly above 240 characters', () => {
    expect(checkPathLength('x'.repeat(240))).toEqual({ length: 240, tooLong: false });
    expect(checkPathLength('x'.repeat(241))).toEqual({ length: 241, tooLong: true });
  });

  it('counts the NFC form', () => {
    expect(checkPathLength(NFD_BRASOV).length).toBe(NFC_BRASOV.length);
  });
});
