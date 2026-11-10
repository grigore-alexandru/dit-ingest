import { describe, expect, expectTypeOf, it } from 'vitest';
import { FILE_STATUSES, type FileStatus } from './status.js';

describe('FILE_STATUSES', () => {
  it('lists exactly the 9 statuses in master-plan order', () => {
    expect(FILE_STATUSES).toEqual([
      'Pending',
      'Copying',
      'Verifying',
      'Verified',
      'Mismatch',
      'Failed',
      'Unreadable',
      'Duplicate',
      'Excluded',
    ]);
    expect(FILE_STATUSES).toHaveLength(9);
  });

  it('types FileStatus as the union of those statuses', () => {
    expectTypeOf<'Verified'>().toExtend<FileStatus>();
    expectTypeOf<FileStatus>().toEqualTypeOf<(typeof FILE_STATUSES)[number]>();
    expectTypeOf<'Bogus'>().not.toExtend<FileStatus>();
  });
});
