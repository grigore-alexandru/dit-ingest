import { describe, expect, it } from 'vitest';
import { isDitError } from '../errors/index.js';
import {
  BUILTIN_TEMPLATES,
  parseTemplate,
  renderFolderPath,
  shouldSkipCategoryLevel,
  type FolderContext,
} from './index.js';

const sf: FolderContext = {
  settings: { name: 'San Francisco', monthLabel: null, startDate: '2026-11-02' },
  categoriesPresent: ['photo', 'video'],
};

function expectInvalid(json: unknown): string[] {
  try {
    parseTemplate(json);
  } catch (e) {
    expect(isDitError(e, 'INVALID_INPUT')).toBe(true);
    return (e as { details: { problems?: string[] } }).details.problems ?? ['schema'];
  }
  throw new Error('expected INVALID_INPUT');
}

describe('built-in templates', () => {
  it('trip: Trip - {Location} - {Month YYYY}/{Category}/Day {NN} - {DD.MM.YYYY}', () => {
    const r = renderFolderPath(BUILTIN_TEMPLATES.trip, sf, {
      category: 'photo',
      dayDate: '2026-11-02',
    });
    expect(r.relPath).toBe('Trip - San Francisco - November 2026/Photos/Day 01 - 02.11.2026');
    expect(r.notes).toEqual([]);
    const v = renderFolderPath(BUILTIN_TEMPLATES.trip, sf, {
      category: 'video',
      dayDate: '2026-11-04',
    });
    expect(v.segments).toEqual([
      'Trip - San Francisco - November 2026',
      'Videos',
      'Day 03 - 04.11.2026',
    ]);
    const a = renderFolderPath(BUILTIN_TEMPLATES.trip, sf, {
      category: 'audio',
      dayDate: '2026-11-02',
    });
    expect(a.segments[1]).toBe('Audio');
  });

  it('event and project templates', () => {
    const ctx: FolderContext = { ...sf, settings: { ...sf.settings, name: 'Ana & Mihai Wedding' } };
    expect(
      renderFolderPath(BUILTIN_TEMPLATES.event, ctx, { category: 'photo', dayDate: '2026-11-02' })
        .relPath,
    ).toBe('Event - Ana & Mihai Wedding - November 2026/Photos/Day 01 - 02.11.2026');
    expect(
      renderFolderPath(BUILTIN_TEMPLATES.project, ctx, { category: 'video', dayDate: '2026-11-03' })
        .relPath,
    ).toBe('Project - Ana & Mihai Wedding - November 2026/Videos/Day 02 - 03.11.2026');
  });

  it('pre-start footage goes to Day 00 with its own date', () => {
    const r = renderFolderPath(BUILTIN_TEMPLATES.trip, sf, {
      category: 'photo',
      dayDate: '2026-11-01',
    });
    expect(r.segments[2]).toBe('Day 00 - 01.11.2026');
  });

  it('two-month trip uses the start month by default and the edited label when set', () => {
    const ctx: FolderContext = {
      ...sf,
      settings: { name: 'Japan', monthLabel: null, startDate: '2026-10-28' },
    };
    const target = { category: 'photo' as const, dayDate: '2026-11-05' };
    expect(renderFolderPath(BUILTIN_TEMPLATES.trip, ctx, target).relPath).toBe(
      'Trip - Japan - October 2026/Photos/Day 09 - 05.11.2026',
    );
    const edited: FolderContext = {
      ...ctx,
      settings: { ...ctx.settings, monthLabel: 'October–November 2026' },
    };
    expect(renderFolderPath(BUILTIN_TEMPLATES.trip, edited, target).segments[0]).toBe(
      'Trip - Japan - October–November 2026',
    );
  });

  it('sanitizes the rendered location visibly and stores NFC', () => {
    const ctx: FolderContext = { ...sf, settings: { ...sf.settings, name: 'Brașov: Old Town.' } };
    const r = renderFolderPath(BUILTIN_TEMPLATES.trip, ctx, {
      category: 'photo',
      dayDate: '2026-11-02',
    });
    expect(r.segments[0]).toBe('Trip - Brașov- Old Town. - November 2026');
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toContain('forbidden characters replaced');
  });

  it('replaces a forbidden char at the end of the location', () => {
    const ctx: FolderContext = { ...sf, settings: { ...sf.settings, name: 'Nice?' } };
    const r = renderFolderPath(BUILTIN_TEMPLATES.trip, ctx, {
      category: 'photo',
      dayDate: '2026-11-02',
    });
    expect(r.segments[0]).toBe('Trip - Nice- - November 2026');
  });
});

describe('category-level skip rule', () => {
  it('skips when the only type matches the last word of the name', () => {
    expect(shouldSkipCategoryLevel('Wedding Photos', ['photo'])).toBe(true);
    expect(shouldSkipCategoryLevel('wedding photos ', ['photo'])).toBe(true);
    expect(shouldSkipCategoryLevel('Photos', ['photo'])).toBe(true);
    expect(shouldSkipCategoryLevel('Drone - Videos', ['video'])).toBe(true);
    expect(shouldSkipCategoryLevel('Interviews Audio', ['audio'])).toBe(true);
  });

  it('does not skip with several types, a different type or no word boundary', () => {
    expect(shouldSkipCategoryLevel('Wedding Photos', ['photo', 'video'])).toBe(false);
    expect(shouldSkipCategoryLevel('Wedding Photos', ['video'])).toBe(false);
    expect(shouldSkipCategoryLevel('MyPhotos', ['photo'])).toBe(false);
    expect(shouldSkipCategoryLevel('Wedding', ['photo'])).toBe(false);
    expect(shouldSkipCategoryLevel('Wedding Photos', [])).toBe(false);
  });

  it('renders without the category level when skipped', () => {
    const ctx: FolderContext = {
      settings: { name: 'Wedding Photos', monthLabel: null, startDate: '2026-11-02' },
      categoriesPresent: ['photo'],
    };
    const r = renderFolderPath(BUILTIN_TEMPLATES.event, ctx, {
      category: 'photo',
      dayDate: '2026-11-02',
    });
    expect(r.relPath).toBe('Event - Wedding Photos - November 2026/Day 01 - 02.11.2026');
    expect(r.categoryLevelSkipped).toBe(true);
  });
});

describe('editable template tree', () => {
  it('round-trips the built-ins through JSON', () => {
    for (const t of Object.values(BUILTIN_TEMPLATES)) {
      expect(parseTemplate(JSON.parse(JSON.stringify(t)))).toEqual(t);
    }
  });

  it('accepts an edited tree and renders it', () => {
    const t = parseTemplate({
      schema: 1,
      kind: 'trip',
      root: {
        segment: '{Location} {Month YYYY}',
        children: [{ segment: 'Day {NN}', children: [{ segment: '{Category}', children: [] }] }],
      },
    });
    const r = renderFolderPath(t, sf, { category: 'video', dayDate: '2026-11-03' });
    expect(r.relPath).toBe('San Francisco November 2026/Day 02/Videos');
  });

  it('rejects unknown tokens, separators, misplaced {Category}, branches and bad shapes', () => {
    const leaf = (segment: string) => ({
      schema: 1,
      kind: 'trip',
      root: { segment, children: [] },
    });
    expect(expectInvalid(leaf('Trip {Nope}'))).toEqual(['unknown token {Nope}']);
    expect(expectInvalid(leaf('a/b'))[0]).toContain('path separator');
    expect(expectInvalid(leaf('x {Category}'))).toEqual([
      '{Category} must be a whole folder level',
    ]);
    expect(expectInvalid(leaf('x {Location'))[0]).toContain('unbalanced brace');
    expectInvalid({
      schema: 1,
      kind: 'trip',
      root: {
        segment: 'a',
        children: [
          { segment: 'b', children: [] },
          { segment: 'c', children: [] },
        ],
      },
    });
    expectInvalid({
      schema: 1,
      kind: 'trip',
      root: { segment: '{Category}', children: [{ segment: '{Category}', children: [] }] },
    });
    expectInvalid({ schema: 2, kind: 'trip', root: { segment: 'a', children: [] } });
    expectInvalid({ schema: 1, kind: 'trip', root: { segment: '', children: [] } });
    expectInvalid(null);
  });
});
