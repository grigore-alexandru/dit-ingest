import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { accounting } from './accounting.js';
import { classify } from './classify.js';
import { groupItems } from './group.js';
import { scanSource } from './scanner.js';

/**
 * Real camera samples (gitignored, READ-ONLY, G12). Looked up in this checkout and, from a git
 * worktree under `.claude/worktrees/`, in the main checkout.
 */
const repoRoot = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '../../../..');
const candidates = [
  nodePath.join(repoRoot, 'fixtures/samples'),
  nodePath.resolve(repoRoot, '../../../fixtures/samples'),
];
const samples = candidates.find((p) => existsSync(p));

describe.skipIf(samples === undefined)('scan of fixtures/samples (read-only)', () => {
  it('classifies the 169 Sony ARW samples as photos and leaves the folder untouched', async () => {
    const dir = samples ?? '';
    const listing = async () =>
      (await fs.readdir(dir, { withFileTypes: true })).map((d) => d.name).sort();
    const before = await listing();
    const statBefore = await fs.lstat(dir);

    const { entries, skippedOs, errors } = await scanSource(dir);
    const classes = entries.map(classify);
    const acc = accounting(entries, classes);

    expect(acc.byCategory.photo).toBe(169);
    expect(acc.total).toBe(entries.length);
    expect(acc.included + acc.excluded).toBe(entries.length);
    expect(skippedOs).toEqual([]);
    expect(errors).toEqual([]);
    const groups = groupItems(entries, classes);
    expect(groups.filter((g) => g.primary.toLowerCase().endsWith('.arw'))).toHaveLength(169);

    expect(await listing()).toEqual(before);
    expect((await fs.lstat(dir)).mtimeMs).toBe(statBefore.mtimeMs);
  });
});
