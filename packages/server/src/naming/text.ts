/** Unicode NFC: the only form the app writes, stores and compares (macOS may hand back NFD). */
export function nfc(s: string): string {
  return s.normalize('NFC');
}

/**
 * Comparison key for names and paths: NFC + simple lowercase. macOS (APFS/HFS+) and Windows (NTFS,
 * exFAT) treat `Day 01` and `day 01` as the same entry, so every comparison goes through this key.
 * Original case is always preserved in what is written and stored.
 */
export function foldKey(s: string): string {
  return s.normalize('NFC').toLowerCase();
}

export function equalsIgnoreCase(a: string, b: string): boolean {
  return foldKey(a) === foldKey(b);
}

/** A set of names compared case-insensitively and NFC-normalized. */
export class CaseInsensitiveNameSet {
  readonly #keys = new Set<string>();

  constructor(names: Iterable<string> = []) {
    for (const n of names) this.add(n);
  }

  add(name: string): void {
    this.#keys.add(foldKey(name));
  }

  has(name: string): boolean {
    return this.#keys.has(foldKey(name));
  }

  get size(): number {
    return this.#keys.size;
  }
}

/** Splits `name` at its last dot. A leading-dot name (".xmp") has no extension. */
export function splitExt(name: string): { stem: string; ext: string } {
  const i = name.lastIndexOf('.');
  if (i <= 0 || i === name.length - 1) return { stem: name, ext: '' };
  return { stem: name.slice(0, i), ext: name.slice(i + 1) };
}

export function joinExt(stem: string, ext: string): string {
  return ext === '' ? stem : `${stem}.${ext}`;
}

/** `DSC0001.ARW` + 2 → `DSC0001_2.ARW`. n = 0 returns the name unchanged. */
export function withCollisionSuffix(name: string, n: number): string {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`invalid collision suffix ${String(n)}`);
  if (n === 0) return name;
  const { stem, ext } = splitExt(name);
  return joinExt(`${stem}_${String(n)}`, ext);
}

/**
 * First free name among `name`, `name_1`, `name_2`, … (G2: nothing is overwritten).
 * `isTaken` must compare case-insensitively (see `CaseInsensitiveNameSet`).
 * `suffix` is 0 when there was no collision; a non-zero suffix is reported as a conflict.
 */
export function resolveCollision(
  name: string,
  isTaken: (candidate: string) => boolean,
): { name: string; suffix: number } {
  for (let n = 0; n < 100_000; n++) {
    const candidate = withCollisionSuffix(name, n);
    if (!isTaken(candidate)) return { name: candidate, suffix: n };
  }
  throw new RangeError(`no free name for ${name}`);
}

/** Windows full-path length above which the preview warns (Explorer/Resolve fail near 260). */
export const LONG_PATH_WARN_CHARS = 240;

/** Length in UTF-16 code units (what Windows MAX_PATH counts) and whether it exceeds 240. */
export function checkPathLength(fullPath: string): { length: number; tooLong: boolean } {
  const length = nfc(fullPath).length;
  return { length, tooLong: length > LONG_PATH_WARN_CHARS };
}
