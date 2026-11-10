import { describe, expect, it } from 'vitest';
import { isReservedName, sanitizeSegment } from './index.js';

describe('sanitizeSegment', () => {
  it('leaves valid names untouched with no note', () => {
    expect(sanitizeSegment('Trip - San Francisco - November 2026')).toEqual({
      value: 'Trip - San Francisco - November 2026',
      changed: false,
      reasons: [],
      note: null,
    });
  });

  it.each([':', '?', '*', '"', '<', '>', '|', '\\', '/'])(
    'replaces forbidden char %s with -',
    (ch) => {
      const r = sanitizeSegment(`a${ch}b`);
      expect(r.value).toBe('a-b');
      expect(r.changed).toBe(true);
      expect(r.reasons).toEqual(['forbidden-char']);
      expect(r.note).toContain('forbidden characters replaced');
    },
  );

  it('removes control characters', () => {
    const r = sanitizeSegment('a\u0001b\tc\u007f');
    expect(r.value).toBe('abc');
    expect(r.reasons).toEqual(['control-char']);
  });

  it('removes trailing dots and spaces', () => {
    expect(sanitizeSegment('Lisbon. . ').value).toBe('Lisbon');
    expect(sanitizeSegment('Lisbon...').reasons).toEqual(['trailing-dot-or-space']);
    expect(sanitizeSegment('  leading kept').value).toBe('  leading kept');
  });

  it.each(['CON', 'prn', 'Aux', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9'])(
    'alters reserved name %s',
    (name) => {
      const r = sanitizeSegment(name);
      expect(r.value).toBe(`${name}_`);
      expect(r.reasons).toEqual(['reserved-name']);
      expect(r.changed).toBe(true);
    },
  );

  it('alters reserved names that carry an extension', () => {
    expect(sanitizeSegment('CON.txt').value).toBe('CON_.txt');
    expect(sanitizeSegment('nul.tar.gz').value).toBe('nul_.tar.gz');
    expect(isReservedName('LPT3.log')).toBe(true);
  });

  it('does not alter near-reserved names', () => {
    for (const n of ['CONSOLE', 'COM10', 'LPT0', 'COM', 'Auxiliary', 'NULL.txt']) {
      expect(sanitizeSegment(n).changed).toBe(false);
    }
  });

  it('replaces an empty result and combines reasons', () => {
    expect(sanitizeSegment(' . ').value).toBe('_');
    const r = sanitizeSegment('AUX:.');
    expect(r.value).toBe('AUX-');
    expect(r.reasons).toEqual(['forbidden-char', 'trailing-dot-or-space']);
    const r2 = sanitizeSegment('AUX.');
    expect(r2.value).toBe('AUX_');
    expect(r2.reasons).toEqual(['trailing-dot-or-space', 'reserved-name']);
  });

  it('returns NFC and does not report normalization as a visible change', () => {
    const r = sanitizeSegment('Brașov');
    expect(r.value).toBe('Brașov');
    expect(r.changed).toBe(false);
  });
});
