import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveAppPaths } from '../config/index.js';
import { runPreflightCli } from '../main.js';
import { buildPreflightDeps } from './build-deps.js';
import {
  nodeVersionOk,
  runDependencyPreflight,
  type FfiCapabilities,
  type PreflightDeps,
} from './dependencies.js';

const goodCaps: FfiCapabilities = {
  platform: 'darwin',
  nocacheRead: true,
  fullFsync: true,
  renameNoReplace: true,
  hideFile: true,
  preventSleep: true,
  preallocate: true,
  errors: [],
};

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-preflight-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function deps(over: Partial<PreflightDeps> = {}): PreflightDeps {
  return {
    selfTest: () => ({ ok: true, failures: [] }),
    ffiCapabilities: () => goodCaps,
    exiftool: () => Promise.resolve('13.61'),
    paths: resolveAppPaths({ env: { DIT_DATA_DIR: tmp } }),
    platform: 'darwin',
    perl: () => Promise.resolve('5.34.1'),
    ...over,
  };
}

const item = (r: Awaited<ReturnType<typeof runDependencyPreflight>>, name: string) =>
  r.items.find((i) => i.name === name);

describe('nodeVersionOk', () => {
  it.each([
    ['24.6.0', true],
    ['24.5.9', false],
    ['25.0.0', true],
    ['22.12.0', false],
    ['nonsense', false],
  ])('%s -> %s', (v, expected) => {
    expect(nodeVersionOk(v)).toBe(expected);
  });
});

describe('runDependencyPreflight', () => {
  it('passes with all dependencies healthy', async () => {
    const r = await runDependencyPreflight(deps());
    expect(r.ok).toBe(true);
    expect(r.items.map((i) => i.name)).toEqual([
      'node',
      'xxh128-selftest',
      'ffi-capabilities',
      'ffi-nocache',
      'exiftool',
      'perl',
      'app-data-dir',
    ]);
    expect(item(r, 'exiftool')).toMatchObject({ ok: true, required: true, version: '13.61' });
  });

  it('reports every failing required item with a fix, and ok=false', async () => {
    fs.writeFileSync(nodePath.join(tmp, 'file-not-dir'), 'x');
    const r = await runDependencyPreflight(
      deps({
        nodeVersion: '22.0.0',
        selfTest: () => ({ ok: false, failures: ['vector 1 mismatch'] }),
        ffiCapabilities: () => ({
          ...goodCaps,
          fullFsync: false,
          renameNoReplace: false,
          errors: ['koffi load failed'],
        }),
        exiftool: () => Promise.reject(new Error('spawn failed')),
        perl: () => Promise.reject(new Error('ENOENT')),
        paths: resolveAppPaths({ env: { DIT_DATA_DIR: nodePath.join(tmp, 'file-not-dir', 'x') } }),
      }),
    );
    expect(r.ok).toBe(false);
    for (const name of [
      'node',
      'xxh128-selftest',
      'ffi-capabilities',
      'exiftool',
      'perl',
      'app-data-dir',
    ]) {
      const i = item(r, name);
      expect(i, name).toMatchObject({ ok: false, required: true });
      expect(i?.fix, name).toBeTruthy();
    }
    expect(item(r, 'ffi-capabilities')?.detail).toContain('fullFsync');
    expect(item(r, 'perl')?.fix).toContain('xcode-select');
    expect(item(r, 'xxh128-selftest')?.detail).toContain('vector 1');
  });

  it('treats missing nocache as a non-required warning', async () => {
    const r = await runDependencyPreflight(
      deps({ ffiCapabilities: () => ({ ...goodCaps, nocacheRead: false }) }),
    );
    expect(r.ok).toBe(true);
    expect(item(r, 'ffi-nocache')).toMatchObject({ ok: false, required: false });
    expect(item(r, 'ffi-nocache')?.fix).toBeTruthy();
  });

  it('skips the perl check outside macOS', async () => {
    const r = await runDependencyPreflight(
      deps({ platform: 'win32', ffiCapabilities: () => ({ ...goodCaps, platform: 'win32' }) }),
    );
    expect(item(r, 'perl')).toBeUndefined();
  });

  it('does not require ffi capabilities on unsupported platforms', async () => {
    const r = await runDependencyPreflight(
      deps({
        platform: 'linux',
        ffiCapabilities: () => ({
          ...goodCaps,
          platform: 'other',
          fullFsync: false,
          renameNoReplace: false,
          nocacheRead: false,
        }),
      }),
    );
    expect(r.ok).toBe(true);
  });

  it('real exiftool, perl, node and data dir pass on this machine', async () => {
    const real = buildPreflightDeps();
    const r = await runDependencyPreflight({
      ...real,
      selfTest: () => ({ ok: true, failures: [] }),
      ffiCapabilities: () => goodCaps,
      paths: resolveAppPaths({ env: { DIT_DATA_DIR: tmp } }),
    });
    expect(r.ok).toBe(true);
    expect(item(r, 'exiftool')?.version).toMatch(/^\d+\.\d+/);
  }, 30_000);
});

describe('runPreflightCli', () => {
  it('prints JSON and returns 0 when ok, 2 otherwise', async () => {
    let out = '';
    expect(await runPreflightCli(deps(), (t) => (out += t))).toBe(0);
    expect((JSON.parse(out) as { ok: boolean }).ok).toBe(true);
    out = '';
    expect(
      await runPreflightCli(
        deps({ selfTest: () => ({ ok: false, failures: ['x'] }) }),
        (t) => (out += t),
      ),
    ).toBe(2);
    expect((JSON.parse(out) as { ok: boolean }).ok).toBe(false);
  });
});
