import fs from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isDitError } from '../errors/index.js';
import { resolveAppPaths, type AppPaths } from './app-paths.js';
import { DEFAULT_CONFIG, loadConfig, saveConfig } from './config.js';
import { ConfigSchema, type AppConfig } from './schema.js';

const MIB = 1024 * 1024;
let tmp: string;
let paths: AppPaths;

beforeEach(async () => {
  tmp = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-config-'));
  paths = resolveAppPaths({ env: { DIT_DATA_DIR: tmp } });
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

async function writeRaw(content: string): Promise<void> {
  await fs.writeFile(paths.configFile, content, 'utf8');
}

describe('defaults', () => {
  it('validate and match the spec table', () => {
    expect(ConfigSchema.parse(DEFAULT_CONFIG)).toEqual(DEFAULT_CONFIG);
    expect(DEFAULT_CONFIG).toEqual({
      server: { port: 47811 },
      copy: {
        blockSizeBytes: 8 * MIB,
        blocksInFlight: 4,
        smallFileThresholdBytes: 8 * MIB,
        smallFileParallelism: 3,
        batchFiles: 50,
        batchMs: 2000,
        readRetryDelaysMs: [250, 1000, 4000],
        fallbackBlockSizes: [MIB, 64 * 1024],
        verifyRetries: 2,
        suspendAfterConsecutiveFailures: 3,
        alsoMd5: false,
        paranoid: false,
        strict: false,
        cascade: 'auto',
      },
      safety: {
        requiredCopies: 2,
        quarantineRetentionDays: 30,
        spaceMarginRatio: 0.02,
        spaceMarginMinBytes: 2 * 1024 * MIB,
      },
      naming: { dayCutoff: '04:00', renameFiles: true, pathWarnLength: 240 },
      categories: { skipProxies: true, skipJpegWhenRaw: false, audioCategory: true },
      health: { reminderDays: 90 },
      ui: { progressHz: 10 },
    });
  });
});

describe('validation', () => {
  const bad = (patch: Partial<Record<keyof AppConfig, unknown>>): boolean =>
    ConfigSchema.safeParse({ ...DEFAULT_CONFIG, ...patch }).success;

  it('rejects out-of-range values', () => {
    expect(bad({ copy: { ...DEFAULT_CONFIG.copy, blockSizeBytes: 4 * MIB } })).toBe(false);
    expect(bad({ copy: { ...DEFAULT_CONFIG.copy, blockSizeBytes: 17 * MIB } })).toBe(false);
    expect(bad({ copy: { ...DEFAULT_CONFIG.copy, smallFileParallelism: 1 } })).toBe(false);
    expect(bad({ copy: { ...DEFAULT_CONFIG.copy, smallFileParallelism: 5 } })).toBe(false);
    expect(bad({ health: { reminderDays: 89 } })).toBe(false);
    expect(bad({ health: { reminderDays: 181 } })).toBe(false);
    expect(bad({ naming: { ...DEFAULT_CONFIG.naming, dayCutoff: '24:00' } })).toBe(false);
    expect(bad({ naming: { ...DEFAULT_CONFIG.naming, dayCutoff: '4:00' } })).toBe(false);
    expect(bad({ copy: { ...DEFAULT_CONFIG.copy, cascade: 'fast' } })).toBe(false);
    expect(bad({ server: { port: 0 } })).toBe(false);
  });

  it('accepts the boundary values', () => {
    expect(
      bad({ copy: { ...DEFAULT_CONFIG.copy, blockSizeBytes: 16 * MIB, smallFileParallelism: 2 } }),
    ).toBe(true);
    expect(
      bad({ copy: { ...DEFAULT_CONFIG.copy, blockSizeBytes: 8 * MIB, smallFileParallelism: 4 } }),
    ).toBe(true);
    expect(bad({ health: { reminderDays: 90 } })).toBe(true);
    expect(bad({ health: { reminderDays: 180 } })).toBe(true);
  });

  it('rejects unknown keys (typos must not pass silently)', () => {
    expect(ConfigSchema.safeParse({ safety: { requiredCopys: 1 } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ extra: 1 }).success).toBe(false);
  });

  it('completes a partial config with defaults', () => {
    const cfg = ConfigSchema.parse({ safety: { requiredCopies: 3 } });
    expect(cfg.safety.requiredCopies).toBe(3);
    expect(cfg.safety.quarantineRetentionDays).toBe(30);
    expect(cfg.server.port).toBe(47811);
  });
});

describe('loadConfig', () => {
  it('missing file: writes defaults (creating the data dir) and returns them', async () => {
    await fs.rm(tmp, { recursive: true, force: true });
    const cfg = await loadConfig(paths);
    expect(cfg).toEqual(DEFAULT_CONFIG);
    const onDisk: unknown = JSON.parse(await fs.readFile(paths.configFile, 'utf8'));
    expect(onDisk).toEqual(DEFAULT_CONFIG);
  });

  it('round-trips a saved config', async () => {
    const cfg: AppConfig = {
      ...DEFAULT_CONFIG,
      safety: { ...DEFAULT_CONFIG.safety, requiredCopies: 3 },
    };
    await saveConfig(paths, cfg);
    expect(await loadConfig(paths)).toEqual(cfg);
  });

  it('invalid values: throws INVALID_INPUT with zod issues and leaves the file untouched', async () => {
    const content = JSON.stringify({ health: { reminderDays: 5 } });
    await writeRaw(content);
    const err = await loadConfig(paths).catch((e: unknown) => e);
    expect(isDitError(err, 'INVALID_INPUT')).toBe(true);
    if (!isDitError(err)) throw new Error('unreachable');
    expect(Array.isArray(err.details.issues)).toBe(true);
    expect(err.message).toContain('health.reminderDays');
    expect(await fs.readFile(paths.configFile, 'utf8')).toBe(content);
  });

  it('malformed JSON: throws INVALID_INPUT and leaves the file untouched', async () => {
    await writeRaw('{ not json');
    const err = await loadConfig(paths).catch((e: unknown) => e);
    expect(isDitError(err, 'INVALID_INPUT')).toBe(true);
    expect(await fs.readFile(paths.configFile, 'utf8')).toBe('{ not json');
  });
});

describe('saveConfig', () => {
  it('rejects an invalid config without touching the existing file', async () => {
    await saveConfig(paths, DEFAULT_CONFIG);
    const before = await fs.readFile(paths.configFile, 'utf8');
    const invalid: AppConfig = { ...DEFAULT_CONFIG, health: { reminderDays: 1 } };
    const err = await saveConfig(paths, invalid).catch((e: unknown) => e);
    expect(isDitError(err, 'INVALID_INPUT')).toBe(true);
    expect(await fs.readFile(paths.configFile, 'utf8')).toBe(before);
  });

  it('leaves no temp files behind on success', async () => {
    await saveConfig(paths, DEFAULT_CONFIG);
    await saveConfig(paths, DEFAULT_CONFIG);
    expect(await fs.readdir(tmp)).toEqual(['config.json']);
  });
});
