import { DitError } from '../errors/index.js';
import { foldKey, nfc } from '../naming/index.js';

/**
 * Canonical stored form of a relative path: NFC, '/' separators, no drive letter, no leading '/',
 * no empty, '.' or '..' segments. Paths in registries are relative to the drive (or card) root so
 * they survive drive-letter and mount-point changes and work on both macOS and Windows.
 */
export function toRegistryPath(p: string): string {
  let s = nfc(p).replaceAll('\\', '/');
  while (s.startsWith('./')) s = s.slice(2);
  const bad =
    s === '' ||
    s.startsWith('/') ||
    /^[A-Za-z]:/u.test(s) ||
    s.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
  if (bad)
    throw new DitError('INVALID_INPUT', `Not a valid relative registry path: "${p}"`, { path: p });
  return s;
}

/** Case-insensitive lookup key of a registry path (NFC + lowercase). */
export function registryPathKey(p: string): string {
  return foldKey(toRegistryPath(p));
}
