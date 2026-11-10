import fs from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  cameraNamesFile,
  defaultCameraNames,
  loadCameraNames,
  modelLabel,
  resolveCameraLabel,
  saveCameraNames,
  setBodyLabel,
} from './camera-names.js';
import { isDitError } from '../errors/index.js';

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
  } catch (e) {
    return isDitError(e) ? e.code : 'not-a-DitError';
  }
  return null;
}

const a7iv = (serial: string | null) => ({ make: 'SONY', model: 'ILCE-7M4', bodySerial: serial });

describe('camera labels', () => {
  it('translates internal model codes; unknown models fall back to a filename-safe model name', () => {
    const t = defaultCameraNames();
    expect(modelLabel(t, { make: 'SONY', model: 'ILCE-6400' })).toBe('A6400');
    expect(modelLabel(t, { make: 'SONY', model: 'ilce-7m4' })).toBe('A7IV');
    expect(modelLabel(t, { make: 'DJI', model: 'FC3582' })).toBe('Mini3Pro');
    expect(modelLabel(t, { make: 'GoPro', model: 'HERO11 Black' })).toBe('HERO11');
    expect(modelLabel(t, { make: 'Apple', model: 'iPhone 15 Pro' })).toBe('iPhone15Pro');
    expect(modelLabel(t, { make: 'Apple', model: 'iPhone 12 mini' })).toBe('iPhone12mini');
    expect(modelLabel(t, { make: 'Acme', model: 'Cam_1 / X' })).toBe('Cam1X');
    expect(modelLabel(t, { make: 'Zoom', model: null })).toBe('Zoom');
    expect(modelLabel(t, { make: null, model: null })).toBeNull();
  });

  it('remembers a body by serial; a second body of the same model gives -A / -B', () => {
    const first = resolveCameraLabel(defaultCameraNames(), a7iv('111'));
    expect(first).toMatchObject({
      label: 'A7IV',
      changed: true,
      renamed: [],
      cameraKey: 'SONY|ILCE-7M4|111',
    });

    const again = resolveCameraLabel(first.table, a7iv('111'));
    expect(again).toMatchObject({ label: 'A7IV', changed: false });

    const second = resolveCameraLabel(first.table, a7iv('222'));
    expect(second.label).toBe('A7IV-B');
    expect(second.renamed).toEqual([
      { cameraKey: 'SONY|ILCE-7M4|111', from: 'A7IV', to: 'A7IV-A' },
    ]);
    expect(resolveCameraLabel(second.table, a7iv('111')).label).toBe('A7IV-A');

    const third = resolveCameraLabel(second.table, a7iv('333'));
    expect(third).toMatchObject({ label: 'A7IV-C', renamed: [] });
    // input tables are never mutated
    expect(Object.keys(first.table.bodies)).toEqual(['SONY|ILCE-7M4|111']);
  });

  it('a user-set label is never renamed automatically', () => {
    const t = setBodyLabel(
      resolveCameraLabel(defaultCameraNames(), a7iv('111')).table,
      a7iv('111'),
      'Main',
    );
    const second = resolveCameraLabel(t, a7iv('222'));
    expect(second.renamed).toEqual([]);
    expect(second.label).toBe('A7IV-A');
    expect(resolveCameraLabel(second.table, a7iv('111')).label).toBe('Main');
  });

  it('without a serial the model label is used and nothing is stored', () => {
    const r = resolveCameraLabel(defaultCameraNames(), a7iv(null));
    expect(r).toMatchObject({ label: 'A7IV', changed: false, cameraKey: 'SONY|ILCE-7M4|' });
  });

  it('rejects invalid or duplicate user labels', () => {
    const t = resolveCameraLabel(defaultCameraNames(), a7iv('111')).table;
    expect(codeOf(() => setBodyLabel(t, a7iv('222'), 'A7_IV'))).toBe('INVALID_INPUT');
    expect(codeOf(() => setBodyLabel(t, a7iv('222'), 'a7iv'))).toBe('INVALID_INPUT');
  });
});

describe('cameras.json', () => {
  let dir: string;
  let paths: { configFile: string };
  beforeEach(async () => {
    dir = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-cameras-'));
    paths = { configFile: nodePath.join(dir, 'config.json') };
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('is created with defaults in the config dir and round-trips', async () => {
    const t = await loadCameraNames(paths);
    expect(cameraNamesFile(paths)).toBe(nodePath.join(dir, 'cameras.json'));
    expect(t.models['ILCE-7M4']).toBe('A7IV');
    const updated = resolveCameraLabel(t, a7iv('111')).table;
    await saveCameraNames(paths, updated);
    expect((await loadCameraNames(paths)).bodies['SONY|ILCE-7M4|111']?.label).toBe('A7IV');
    expect((await fs.readdir(dir)).sort()).toEqual(['cameras.json']);
  });

  it('user edits override defaults', async () => {
    await fs.writeFile(
      cameraNamesFile(paths),
      JSON.stringify({ schema: 1, models: { 'ILCE-7M4': 'Alpha' } }),
    );
    const t = await loadCameraNames(paths);
    expect(modelLabel(t, { make: 'SONY', model: 'ILCE-7M4' })).toBe('Alpha');
    expect(modelLabel(t, { make: 'SONY', model: 'ILCE-6400' })).toBe('A6400');
  });

  it('an invalid file throws INVALID_INPUT and is left untouched', async () => {
    const bad = JSON.stringify({ schema: 1, models: { X: 'bad label' } });
    await fs.writeFile(cameraNamesFile(paths), bad);
    await expect(loadCameraNames(paths)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await fs.writeFile(cameraNamesFile(paths), '{oops');
    await expect(loadCameraNames(paths)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(await fs.readFile(cameraNamesFile(paths), 'utf8')).toBe('{oops');
  });
});
