/**
 * Guards every write path (G1). Implementations throw `SOURCE_WRITE_FORBIDDEN` when `absPath`
 * lies on a source (card or folder source). Callers invoke it before creating or modifying any file.
 */
export interface WriteGuard {
  assertWritable(absPath: string): void;
}
