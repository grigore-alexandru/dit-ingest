import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import nodePath from 'node:path';
import type { IsoUtc, WriteGuard, WriteTestResult } from '@dit/shared';
import type { Clock } from '../clock/index.js';
import { loadNativeOs } from '../platform/ffi/index.js';
import { DIT_DIR } from '../registry/index.js';

const TEST_BYTES = 64 * 1024;

/**
 * Temp file name of the write test. It matches exactly the app's own temp-file pattern (`~dit-<uuid>.part`,
 * hidden with a leading dot on macOS), the only kind of file the app deletes on its own (G3).
 */
export function writeTestFileName(platform: NodeJS.Platform = process.platform): string {
  return `${platform === 'darwin' ? '.' : ''}~dit-${randomUUID()}.part`;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Destination write test (spec "Drive read-only sau fără permisiuni"): temp file in `<root>/_DIT`, fsync,
 * read back and compare, delete. Every write path is checked by the WriteGuard first, so it can never touch
 * a source (G1). Never throws: a failure is reported in the result.
 */
export async function runWriteTest(
  root: string,
  guard: WriteGuard,
  clock: Clock,
  platform: NodeJS.Platform = process.platform,
): Promise<WriteTestResult> {
  const atUtc = clock.nowUtcIso() as IsoUtc;
  const ditDir = nodePath.join(root, DIT_DIR);
  const tmp = nodePath.join(ditDir, writeTestFileName(platform));
  const data = randomBytes(TEST_BYTES);
  let created = false;
  let result: WriteTestResult;
  try {
    guard.assertWritable(ditDir);
    guard.assertWritable(tmp);
    await fs.mkdir(ditDir, { recursive: true });
    const fh = await fs.open(tmp, 'wx');
    created = true;
    try {
      await fh.writeFile(data);
      await fh.sync();
      if (platform === 'darwin' && process.platform === 'darwin') {
        const os = loadNativeOs();
        if (os.capabilities().fullFsync) os.fullFsync(fh.fd);
      }
    } finally {
      await fh.close();
    }
    const back = await fs.readFile(tmp);
    result = back.equals(data)
      ? { ok: true, error: null, atUtc }
      : { ok: false, error: 'read-back differs from the written data', atUtc };
  } catch (err) {
    result = { ok: false, error: messageOf(err), atUtc };
  }
  if (created) {
    try {
      guard.assertWritable(tmp);
      await fs.unlink(tmp);
    } catch (err) {
      // A leftover matches the `~dit-<uuid>.part` pattern and is cleaned like any other temp file.
      if (result.ok)
        result = { ok: false, error: `cannot delete test file: ${messageOf(err)}`, atUtc };
    }
  }
  return result;
}
