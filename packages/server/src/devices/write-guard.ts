import fs from 'node:fs';
import nodePath from 'node:path';
import { DitError } from '../errors/index.js';

export interface WriteGuard {
  /** Throws `SOURCE_WRITE_FORBIDDEN` when `absPath` is a source mount or inside one (G1). */
  assertWritable(absPath: string): void;
  /** The source root containing `absPath`, or null. */
  sourceContaining(absPath: string): string | null;
}

export interface WriteGuardOptions {
  platform?: NodeJS.Platform;
  /** Resolves symlinks of an existing path; defaults to `fs.realpathSync.native`. */
  realpath?: (p: string) => string;
}

/**
 * Builds the guard every write API calls first. `sources` is read on every check, so newly inserted
 * cards are protected immediately. Comparison is NFC and, on macOS/Windows (case-insensitive
 * filesystems by default), case-insensitive; symlinks are resolved on the longest existing prefix so
 * a link pointing into a card is caught too.
 */
export function createWriteGuard(
  sources: () => string[],
  opts: WriteGuardOptions = {},
): WriteGuard {
  const platform = opts.platform ?? process.platform;
  const pathApi = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const realpath = opts.realpath ?? ((p: string) => fs.realpathSync.native(p));
  const foldCase = platform === 'darwin' || platform === 'win32';

  const canonical = (p: string): string => {
    let resolved = pathApi.resolve(
      p.startsWith('\\\\?\\') && !p.startsWith('\\\\?\\Volume{') ? p.slice(4) : p,
    );
    // Resolve symlinks on the longest prefix that exists; keep the not-yet-created remainder as is.
    const rest: string[] = [];
    let cur = resolved;
    for (;;) {
      try {
        resolved =
          rest.length === 0 ? realpath(cur) : pathApi.join(realpath(cur), ...rest.reverse());
        break;
      } catch {
        const parent = pathApi.dirname(cur);
        if (parent === cur) break;
        rest.push(pathApi.basename(cur));
        cur = parent;
      }
    }
    let out = resolved.normalize('NFC');
    if (platform === 'win32') out = out.replace(/\//g, '\\');
    if (foldCase) out = out.toLowerCase();
    return out.length > 1 && (out.endsWith('/') || out.endsWith('\\')) && !/^[a-z]:\\$/i.test(out)
      ? out.slice(0, -1)
      : out;
  };

  const isInside = (child: string, root: string): boolean => {
    if (child === root) return true;
    const withSep = root.endsWith(pathApi.sep) ? root : root + pathApi.sep;
    return child.startsWith(withSep);
  };

  const sourceContaining = (absPath: string): string | null => {
    const target = canonical(absPath);
    for (const src of sources()) {
      if (src === '') continue;
      if (isInside(target, canonical(src))) return src;
    }
    return null;
  };

  return {
    sourceContaining,
    assertWritable(absPath) {
      if (absPath === '' || !pathApi.isAbsolute(absPath)) {
        throw new DitError('INVALID_INPUT', 'Write paths must be absolute', { path: absPath });
      }
      const src = sourceContaining(absPath);
      if (src !== null) {
        throw new DitError(
          'SOURCE_WRITE_FORBIDDEN',
          'Refusing to write on a source card or folder',
          {
            path: absPath,
            source: src,
          },
        );
      }
    },
  };
}
