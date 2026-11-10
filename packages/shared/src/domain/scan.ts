import type { Category, ExcludeReason, FileRole } from './media.js';

/** One regular file found on a source by the read-only scanner. */
export interface ScanEntry {
  relPath: string; // NFC, '/' separators, relative to the scan root
  absPath: string; // OS path exactly as found on disk (used to open the file read-only)
  name: string; // NFC base name, original case
  ext: string; // lowercase, without the dot; '' when the name has no extension
  sizeBytes: number;
  mtimeMs: number;
  birthtimeMs: number;
}

export type ScanIssueCode =
  | 'symlink-skipped' // symlinks are never followed
  | 'special-file-skipped' // fifo, socket, device…
  | 'dir-unreadable'
  | 'stat-failed'
  | 'normalization-collision'; // two on-disk names map to the same NFC relPath (both kept)

export interface ScanIssue {
  relPath: string; // NFC, '/' separators
  code: ScanIssueCode;
  errno: string | null; // e.g. 'EACCES'
  message: string;
}

export interface ScanResult {
  entries: ScanEntry[]; // sorted by relPath (code-unit order)
  skippedOs: string[]; // relPaths of OS-written directories that were not descended into
  errors: ScanIssue[];
}

export type ClassificationFlag = 'possibly-corrupt' | 'zero-bytes';

export interface Classification {
  category: Category;
  role: FileRole;
  excludeReason?: ExcludeReason; // present ⇔ the file is skipped (still counted)
  flags: ClassificationFlag[];
}

export type MediaGroupKind =
  | 'single'
  | 'raw-jpeg'
  | 'live-photo'
  | 'chapters'
  | 'structured-clip'
  | 'insta360-pair'
  | 'sidecar-bundle';

export type MediaGroupFlag = 'burst-sequence';

/** Files that stay together (same day, same name prefix). Excluded files are never grouped. */
export interface MediaGroup {
  groupId: string; // deterministic: the primary's relPath
  kind: MediaGroupKind;
  members: string[]; // relPaths; primary first; chapters/splits in recording order
  primary: string; // relPath
  unitRoot: string | null; // structured-clip: relPath of the folder copied as a unit (.RDC / P2 CONTENTS)
  flags: MediaGroupFlag[];
  sequenceId: string | null; // burst/timelapse run id (relPath of the run's first JPEG); flag only in v1
}

export interface ScanAccounting {
  total: number; // === entries.length
  included: number; // files that will be copied
  byCategory: Record<Category, number>; // included files only
  excluded: number;
  excludedByReason: Record<ExcludeReason, number>;
  zeroBytes: number; // included files flagged zero-bytes
  possiblyCorrupt: number; // included files flagged possibly-corrupt
}
