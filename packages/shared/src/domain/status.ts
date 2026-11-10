export const FILE_STATUSES = [
  'Pending',
  'Copying',
  'Verifying',
  'Verified',
  'Mismatch',
  'Failed',
  'Unreadable',
  'Duplicate',
  'Excluded',
] as const;
export type FileStatus = (typeof FILE_STATUSES)[number];
export type CardHealth = 'safe-to-format' | 'single-copy' | 'errors' | 'incomplete';
export type CardRecognition =
  'same-unchanged' | 'same-new-files' | 'same-deleted-files' | 'reformatted' | 'unknown';
export type ReplicaStatus = 'in-sync' | 'behind' | 'divergent' | 'missing';
export type JobState =
  'pending' | 'running' | 'paused' | 'interrupted' | 'completed' | 'failed' | 'cancelled';
