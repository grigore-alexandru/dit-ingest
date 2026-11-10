import fs from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveAppPaths, type AppPaths } from './app-paths.js';
import { DEFAULT_CONFIG, loadConfig, saveConfig } from './config.js';
import type { AppConfig } from './schema.js';

const crash = vi.hoisted(() => ({ armed: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const rename: typeof actual.rename = async (from, to) => {
    if (crash.armed) throw new Error('simulated crash before rename');
    await actual.rename(from, to);
  };
  return { ...actual, default: { ...actual, rename }, rename };
});

let tmp: string;
let paths: AppPaths;

beforeEach(async () => {
  tmp = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-config-atomic-'));
  paths = resolveAppPaths({ env: { DIT_DATA_DIR: tmp } });
});

afterEach(async () => {
  crash.armed = false;
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('saveConfig atomicity', () => {
  it('a crash between write and rename leaves the original intact and a complete temp file', async () => {
    const original: AppConfig = {
      ...DEFAULT_CONFIG,
      safety: { ...DEFAULT_CONFIG.safety, requiredCopies: 3 },
    };
    await saveConfig(paths, original);
    const before = await fs.readFile(paths.configFile, 'utf8');

    crash.armed = true;
    const updated: AppConfig = {
      ...DEFAULT_CONFIG,
      safety: { ...DEFAULT_CONFIG.safety, requiredCopies: 4 },
    };
    await expect(saveConfig(paths, updated)).rejects.toThrow('simulated crash');
    crash.armed = false;

    expect(await fs.readFile(paths.configFile, 'utf8')).toBe(before);
    expect(await loadConfig(paths)).toEqual(original);

    const leftovers = (await fs.readdir(tmp)).filter((n) => n.endsWith('.tmp'));
    expect(leftovers).toHaveLength(1);
    const tmpContent: unknown = JSON.parse(
      await fs.readFile(nodePath.join(tmp, leftovers[0] ?? ''), 'utf8'),
    );
    expect(tmpContent).toEqual(updated);
  });
});
