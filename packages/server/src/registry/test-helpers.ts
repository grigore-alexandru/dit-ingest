import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import type { WriteGuard } from '@dit/shared';
import { createFakeClock } from '../clock/index.js';
import { DitError } from '../errors/index.js';

/** Test-only helpers (not exported from the registry index). */
export function makeTempDir(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-registry-'));
  return {
    dir,
    cleanup: () => {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface RecordingGuard extends WriteGuard {
  calls: string[];
  /** Paths under these prefixes are treated as sources. */
  forbidden: string[];
}

export function recordingGuard(): RecordingGuard {
  const g: RecordingGuard = {
    calls: [],
    forbidden: [],
    assertWritable(absPath: string): void {
      g.calls.push(absPath);
      if (g.forbidden.some((p) => absPath === p || absPath.startsWith(p + nodePath.sep))) {
        throw new DitError('SOURCE_WRITE_FORBIDDEN', `write to source ${absPath}`, {
          path: absPath,
        });
      }
    },
  };
  return g;
}

export const T0 = Date.UTC(2026, 10, 9, 12, 0, 0);
export function fakeClock(): ReturnType<typeof createFakeClock> {
  return createFakeClock(T0);
}
