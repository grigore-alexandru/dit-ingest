import type {
  Category,
  Classification,
  ExcludeReason,
  ScanAccounting,
  ScanEntry,
} from '@dit/shared';
import { DitError } from '../errors/index.js';

/**
 * Counts every scanned file exactly once: either included (per category) or excluded (per reason).
 * Throws if the books do not balance, so a report can never silently lose a file (G6).
 */
export function accounting(
  entries: readonly ScanEntry[],
  classifications: readonly Classification[],
): ScanAccounting {
  if (classifications.length !== entries.length) {
    throw new DitError('INVALID_INPUT', 'entries and classifications differ in length', {
      entries: entries.length,
      classifications: classifications.length,
    });
  }
  const byCategory: Record<Category, number> = { photo: 0, video: 0, audio: 0, other: 0 };
  const excludedByReason: Record<ExcludeReason, number> = {
    junk: 0,
    system: 0,
    proxy: 0,
    thumbnail: 0,
    'user-excluded': 0,
    'os-metadata': 0,
  };
  let zeroBytes = 0;
  let possiblyCorrupt = 0;
  for (const c of classifications) {
    if (c.excludeReason !== undefined) {
      excludedByReason[c.excludeReason] += 1;
      continue;
    }
    byCategory[c.category] += 1;
    if (c.flags.includes('zero-bytes')) zeroBytes += 1;
    if (c.flags.includes('possibly-corrupt')) possiblyCorrupt += 1;
  }
  const included = Object.values(byCategory).reduce((a, b) => a + b, 0);
  const excluded = Object.values(excludedByReason).reduce((a, b) => a + b, 0);
  if (included + excluded !== entries.length) {
    throw new DitError('INTERNAL', 'Scan accounting does not balance', {
      total: entries.length,
      included,
      excluded,
    });
  }
  return {
    total: entries.length,
    included,
    byCategory,
    excluded,
    excludedByReason,
    zeroBytes,
    possiblyCorrupt,
  };
}
